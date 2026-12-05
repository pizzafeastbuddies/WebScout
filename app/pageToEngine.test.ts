import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FixtureFetcher } from '../engine/fetch/fixtureFetcher';
import { runRetrieval } from '../engine/run/pipeline';
import { DEMO_PAGES, DEMO_URLS, DemoSearchProvider } from '../src/lib/demoFixtures';
import { checkEngine, EngineServerError, runQuery } from '../src/lib/engineClient';
import { createEngineServer, emptyAnswer, type EngineApi } from './engineHttp.ts';

/**
 * The web page's own client code, talking to the real server code over real HTTP.
 *
 * The page and the server are written and tested apart. This is the one test that checks
 * they agree on the contract: the request the page sends, and the result it expects back.
 * Only the engine's sources are saved pages, so it needs no network beyond this computer.
 */

let running: Server | undefined;

afterEach(async () => {
  if (running) {
    const server = running;
    running = undefined;
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

async function startServer(model: string | null, retrieveOverride?: EngineApi['retrieve']): Promise<string> {
  const deps = { fetcher: new FixtureFetcher(DEMO_PAGES), searchProviders: { wikimedia: new DemoSearchProvider() } };
  const api: EngineApi = {
    model,
    retrieve: retrieveOverride ?? (async (request) => ({ kind: 'response', response: await runRetrieval(request, deps) })),
    answer: async () => emptyAnswer(),
  };
  running = createEngineServer(api);
  await new Promise<void>((done) => running!.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(running.address() as AddressInfo).port}`;
}

describe('the page talking to the engine server', () => {
  it('finds the engine and its model', async () => {
    const baseUrl = await startServer('MiniCPM5-2B');
    expect(await checkEngine({ baseUrl })).toEqual({ state: 'connected', model: 'MiniCPM5-2B' });
  });

  it('finds the engine when it has no model', async () => {
    const baseUrl = await startServer(null);
    expect(await checkEngine({ baseUrl })).toEqual({ state: 'connected', model: null });
  });

  it('gets the same result the engine gives inside the browser', async () => {
    const baseUrl = await startServer(null);
    const request = {
      question: 'What is the peak throughput in Chile?',
      startUrl: DEMO_URLS.spec,
      options: { maxPages: 5, maxDepth: 1, allowSearch: true },
    };

    const viaServer = await runQuery(request, 'engine', { baseUrl });
    const inBrowser = await runQuery(request, 'demo');

    expect(viaServer.answer).toBe('640 Gbit/s');
    expect(viaServer).toEqual(JSON.parse(JSON.stringify(inBrowser)));
  });

  it('gets an abstention in full', async () => {
    const baseUrl = await startServer(null);
    const response = await runQuery(
      { question: 'What is the peak throughput of the Nimbus Relay in Antarctica?', startUrl: DEMO_URLS.spec },
      'engine',
      { baseUrl },
    );
    expect(response.abstained).toBe(true);
    expect(response.abstainReason).toBe('no_evidence');
    expect(response.answer).toBeNull();
  });

  it('turns a server that ran out of time into a plain message', async () => {
    const baseUrl = await startServer(null, async () => ({ kind: 'time_budget' }));
    const error = await runQuery({ question: 'q' }, 'engine', { baseUrl }).catch((e) => e);
    expect(error).toBeInstanceOf(EngineServerError);
    expect(error.message).toContain('too long');
  });

  it('turns a server that failed into a plain message', async () => {
    const baseUrl = await startServer(null, async () => ({ kind: 'engine_error' }));
    const error = await runQuery({ question: 'q' }, 'engine', { baseUrl }).catch((e) => e);
    expect(error).toBeInstanceOf(EngineServerError);
    expect(error.message).toContain('hit an error');
  });

  it('says the engine is offline when nothing is listening', async () => {
    const baseUrl = await startServer(null);
    await new Promise<void>((done) => running!.close(() => done()));
    running = undefined;
    expect(await checkEngine({ baseUrl, timeoutMs: 1_000 })).toEqual({ state: 'offline' });
    const error = await runQuery({ question: 'q' }, 'engine', { baseUrl, timeoutMs: 1_000 }).catch((e) => e);
    expect(error).toBeInstanceOf(EngineServerError);
    expect(error.message).toContain('npm run web');
  });
});
