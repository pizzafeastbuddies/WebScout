import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { Agent, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { RetrievalRequest, RetrievalResponse } from '../engine/contract/internal';
import { FixtureFetcher } from '../engine/fetch/fixtureFetcher';
import { runRetrieval } from '../engine/run/pipeline';
import { DEMO_PAGES, DEMO_URLS, DemoSearchProvider } from '../src/lib/demoFixtures';
import {
  createEngineServer,
  emptyAnswer,
  isLoopbackHost,
  refuseOutsiders,
  toRetrievalRequest,
  type AnswerPayload,
  type EngineApi,
  type RetrieveResult,
} from './engineHttp.ts';

// ---- a stand-in engine and a way to call the server -------------------------------

interface Calls {
  retrieve: RetrievalRequest[];
  answer: Array<[string, string | undefined]>;
}

const SAMPLE = { question: 'q', answer: '42', abstained: false, evidence: [], sources: [], trace: [] } as unknown as RetrievalResponse;

function standIn(overrides: Partial<EngineApi> = {}): { api: EngineApi; calls: Calls } {
  const calls: Calls = { retrieve: [], answer: [] };
  const api: EngineApi = {
    model: null,
    async retrieve(request) {
      calls.retrieve.push(request);
      return { kind: 'response', response: SAMPLE };
    },
    async answer(question, url) {
      calls.answer.push([question, url]);
      return { answer: 'Paris', confidence: 0.9, sources: ['https://example.org/a'], abstainReason: null, timedOut: false, ms: 12 };
    },
    ...overrides,
  };
  return { api, calls };
}

let running: Server | undefined;
const cleanup: string[] = [];

async function start(api: EngineApi, staticDir?: string, extra: { maxBodyBytes?: number } = {}): Promise<number> {
  running = createEngineServer(api, { staticDir, ...extra });
  await new Promise<void>((done) => running!.listen(0, '127.0.0.1', done));
  return (running.address() as AddressInfo).port;
}

afterEach(async () => {
  if (running) {
    const server = running;
    running = undefined;
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

afterAll(() => {
  for (const dir of cleanup) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: () => any;
}

function call(
  port: number,
  method: string,
  path: string,
  options: { body?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: options.headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', fail);
    req.end(options.body);
  });
}

const JSON_TYPE = { 'content-type': 'application/json' };

function post(port: number, path: string, body: unknown, headers: Record<string, string> = JSON_TYPE): Promise<Reply> {
  return call(port, 'POST', path, { body: typeof body === 'string' ? body : JSON.stringify(body), headers });
}

// ---- the small pure functions -------------------------------------------------------

describe('isLoopbackHost', () => {
  it('accepts the names of this computer, with or without a port', () => {
    for (const host of ['localhost', 'localhost:3000', '127.0.0.1', '127.0.0.1:8765', '[::1]', '[::1]:8765', 'LOCALHOST:1']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  it('refuses other names, including look-alikes', () => {
    for (const host of ['evil.example', 'evil.example:8765', 'localhost.evil.example', '127.0.0.1.evil.example', '192.168.1.5:8765', '0.0.0.0', 'a b', '']) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});

describe('refuseOutsiders', () => {
  it('lets a request through that names this computer and has no Origin', () => {
    expect(refuseOutsiders({ host: '127.0.0.1:8765' })).toBeNull();
    expect(refuseOutsiders({})).toBeNull();
  });

  it('lets the page of this same server through', () => {
    expect(refuseOutsiders({ host: '127.0.0.1:8765', origin: 'http://127.0.0.1:8765' })).toBeNull();
    expect(refuseOutsiders({ host: 'localhost:8765', origin: 'http://localhost:8765' })).toBeNull();
  });

  it('refuses a Host that is not this computer', () => {
    expect(refuseOutsiders({ host: 'evil.example:8765' })).toEqual({ status: 403, error: 'forbidden_host' });
  });

  it('refuses any other Origin, even from this computer', () => {
    for (const origin of ['https://evil.example', 'http://localhost:3000', 'http://127.0.0.1:9999', 'null', 'not a url', 'https://127.0.0.1:8765']) {
      expect(refuseOutsiders({ host: '127.0.0.1:8765', origin }), origin).toEqual({ status: 403, error: 'forbidden_origin' });
    }
  });
});

describe('toRetrievalRequest', () => {
  it('keeps the question, the start page and the three options the page has', () => {
    expect(toRetrievalRequest({ question: '  What?  ', startUrl: ' https://a.example ', options: { maxPages: 3, maxDepth: 0, allowSearch: false } })).toEqual({
      question: 'What?',
      startUrl: 'https://a.example',
      options: { maxPages: 3, maxDepth: 0, allowSearch: false },
    });
  });

  it('drops options it does not know and options of the wrong type', () => {
    const result = toRetrievalRequest({ question: 'q', options: { timeoutMs: 1, searchProvider: 'x', maxPages: '9', allowSearch: 'yes' } });
    expect(result).toEqual({ question: 'q', startUrl: undefined, options: {} });
  });

  it('refuses a request with no question', () => {
    for (const value of [null, 'text', 5, [], {}, { question: '' }, { question: '   ' }, { question: 7 }]) {
      expect(toRetrievalRequest(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('treats a blank start page as none', () => {
    expect(toRetrievalRequest({ question: 'q', startUrl: '   ' })?.startUrl).toBeUndefined();
  });
});

// ---- the routes -----------------------------------------------------------------------

describe('GET /healthz', () => {
  it('says it is the WebScout engine, and that no model is set', async () => {
    const port = await start(standIn().api);
    const reply = await call(port, 'GET', '/healthz');
    expect(reply.status).toBe(200);
    expect(reply.json()).toEqual({ status: 'ok', service: 'webscout-engine', model: null });
  });

  it('names the model when one is set', async () => {
    const port = await start(standIn({ model: 'MiniCPM5-2B' }).api);
    expect((await call(port, 'GET', '/healthz')).json().model).toBe('MiniCPM5-2B');
  });

  it('ignores a query string', async () => {
    const port = await start(standIn().api);
    expect((await call(port, 'GET', '/healthz?x=1')).status).toBe(200);
  });
});

describe('POST /answer (the contest client)', () => {
  it('passes the question and the page on, and returns the short answer', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    const reply = await post(port, '/answer', { question: '  Capital of France?  ', url: ' https://example.org/p ' });
    expect(reply.status).toBe(200);
    const payload: AnswerPayload = reply.json();
    expect(payload.answer).toBe('Paris');
    expect(calls.answer).toEqual([['Capital of France?', 'https://example.org/p']]);
  });

  it('treats a blank page address as none', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    await post(port, '/answer', { question: 'q', url: '  ' });
    expect(calls.answer).toEqual([['q', undefined]]);
  });

  it('answers 400 with an empty answer when there is no question', async () => {
    const port = await start(standIn().api);
    const reply = await post(port, '/answer', { question: '   ' });
    expect(reply.status).toBe(400);
    expect(reply.json()).toEqual(emptyAnswer({ abstainReason: 'no_question' }));
  });

  it('answers 400 "bad_request" for a body that is not JSON, or is JSON that cannot hold a question', async () => {
    const port = await start(standIn().api);
    for (const body of ['not json', 'null', '']) {
      const reply = await post(port, '/answer', body);
      expect(reply.status, body).toBe(400);
      expect(reply.json(), body).toEqual(emptyAnswer({ abstainReason: 'bad_request' }));
    }
  });

  it('answers 400 "no_question" for JSON that holds no question', async () => {
    const port = await start(standIn().api);
    for (const body of ['[]', '{}', '{"question":5}']) {
      const reply = await post(port, '/answer', body);
      expect(reply.status, body).toBe(400);
      expect(reply.json(), body).toEqual(emptyAnswer({ abstainReason: 'no_question' }));
    }
  });
});

describe('POST /retrieve (the web page)', () => {
  it('returns the full result and passes the request on', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    const reply = await post(port, '/retrieve', {
      question: 'What?',
      startUrl: 'https://example.org/p',
      options: { maxPages: 2, maxDepth: 0, allowSearch: false, timeoutMs: 1 },
    });
    expect(reply.status).toBe(200);
    expect(reply.json()).toEqual(JSON.parse(JSON.stringify(SAMPLE)));
    expect(calls.retrieve).toEqual([
      { question: 'What?', startUrl: 'https://example.org/p', options: { maxPages: 2, maxDepth: 0, allowSearch: false } },
    ]);
  });

  it('answers 400 when there is no question or the body is not JSON', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    const none = await post(port, '/retrieve', { question: ' ' });
    expect(none.status).toBe(400);
    expect(none.json()).toEqual({ error: 'no_question' });
    const broken = await post(port, '/retrieve', '{oops');
    expect(broken.status).toBe(400);
    expect(broken.json()).toEqual({ error: 'bad_request' });
    expect(calls.retrieve).toHaveLength(0);
  });

  it('answers 504 when the engine ran out of time, and 500 when it failed', async () => {
    const slow = await start(standIn({ retrieve: async (): Promise<RetrieveResult> => ({ kind: 'time_budget' }) }).api);
    const late = await post(slow, '/retrieve', { question: 'q' });
    expect(late.status).toBe(504);
    expect(late.json()).toEqual({ error: 'time_budget' });
    await afterEachNow();

    const broken = await start(standIn({ retrieve: async (): Promise<RetrieveResult> => ({ kind: 'engine_error' }) }).api);
    const failed = await post(broken, '/retrieve', { question: 'q' });
    expect(failed.status).toBe(500);
    expect(failed.json()).toEqual({ error: 'engine_error' });
  });

  it('survives a body over the size limit, and does not call the engine', async () => {
    const { api, calls } = standIn();
    const port = await start(api, undefined, { maxBodyBytes: 100 });
    await post(port, '/retrieve', { question: 'x'.repeat(2_000) }).catch(() => null);
    expect(calls.retrieve).toHaveLength(0);
    expect((await call(port, 'GET', '/healthz')).status).toBe(200);
  });
});

/** Stops the running server now, so a test can start a second one. */
async function afterEachNow(): Promise<void> {
  if (running) {
    const server = running;
    running = undefined;
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

// ---- the guard, over real HTTP -----------------------------------------------------------

describe('the guard', () => {
  it('refuses a Host that is not this computer, on every route, and never calls the engine', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    const headers = { host: 'evil.example:8765' };
    for (const [method, path] of [['GET', '/healthz'], ['GET', '/'], ['POST', '/retrieve'], ['POST', '/answer']] as const) {
      const reply = await call(port, method, path, { body: '{"question":"q"}', headers: { ...JSON_TYPE, ...headers } });
      expect(reply.status, `${method} ${path}`).toBe(403);
      expect(reply.json()).toEqual({ error: 'forbidden_host' });
    }
    expect(calls.retrieve).toHaveLength(0);
    expect(calls.answer).toHaveLength(0);
  });

  it('closes the connection after a refusal, so the unread body cannot upset the next request', async () => {
    const port = await start(standIn().api);
    const agent = new Agent({ keepAlive: true });
    try {
      for (let round = 0; round < 20; round += 1) {
        const refused = await new Promise<number>((done, fail) => {
          const req = httpRequest(
            { host: '127.0.0.1', port, method: 'GET', path: '/', agent, headers: { host: 'evil.example', 'content-length': '16' } },
            (res) => {
              res.resume();
              expect(res.headers.connection).toBe('close');
              res.on('end', () => done(res.statusCode ?? 0));
            },
          );
          req.on('error', fail);
          req.end('{"question":"q"}\n');
        });
        expect(refused).toBe(403);
        expect((await call(port, 'GET', '/healthz')).status).toBe(200);
      }
    } finally {
      agent.destroy();
    }
  });

  it('refuses a request from another website, including the plain-text trick', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    const origins = ['https://evil.example', 'http://localhost:3000', 'null'];
    for (const origin of origins) {
      const asJson = await post(port, '/retrieve', { question: 'q', startUrl: 'http://192.168.1.1/' }, { ...JSON_TYPE, origin });
      expect(asJson.status, origin).toBe(403);
      expect(asJson.json()).toEqual({ error: 'forbidden_origin' });
      // A "simple" cross-site request is plain text, so a browser sends it with no preflight.
      const asText = await post(port, '/retrieve', '{"question":"q","startUrl":"http://192.168.1.1/"}', { 'content-type': 'text/plain', origin });
      expect(asText.status, origin).toBe(403);
    }
    expect(calls.retrieve).toHaveLength(0);
  });

  it('accepts the page this same server gives out', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    const reply = await post(port, '/retrieve', { question: 'q' }, { ...JSON_TYPE, origin: `http://127.0.0.1:${port}` });
    expect(reply.status).toBe(200);
    expect(calls.retrieve).toHaveLength(1);
    const health = await call(port, 'GET', '/healthz', { headers: { origin: `http://127.0.0.1:${port}` } });
    expect(health.status).toBe(200);
  });

  it('does not offer cross-origin access at all: no CORS headers, and no preflight answer', async () => {
    const port = await start(standIn().api);
    const allowed = await call(port, 'GET', '/healthz');
    const preflight = await call(port, 'OPTIONS', '/retrieve', {
      headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    const sameSite = await call(port, 'OPTIONS', '/retrieve', { headers: { origin: `http://127.0.0.1:${port}` } });
    for (const reply of [allowed, preflight, sameSite]) {
      expect(Object.keys(reply.headers).filter((name) => name.startsWith('access-control-'))).toEqual([]);
    }
    expect(preflight.status).toBe(403);
    expect(sameSite.status).toBe(404);
  });

  it('wants JSON for a POST', async () => {
    const { api, calls } = standIn();
    const port = await start(api);
    for (const path of ['/retrieve', '/answer']) {
      const variants: Array<Record<string, string>> = [
        { 'content-type': 'text/plain' },
        { 'content-type': 'application/x-www-form-urlencoded' },
        {},
      ];
      for (const headers of variants) {
        const reply = await post(port, path, '{"question":"q"}', headers);
        expect(reply.status, `${path} ${JSON.stringify(headers)}`).toBe(415);
        expect(reply.json()).toEqual({ error: 'unsupported_media_type' });
      }
    }
    expect(calls.retrieve).toHaveLength(0);
    expect(calls.answer).toHaveLength(0);

    const withCharset = await post(port, '/retrieve', { question: 'q' }, { 'content-type': 'application/json; charset=utf-8' });
    expect(withCharset.status).toBe(200);
  });

  it('answers 404 to anything it does not know', async () => {
    const port = await start(standIn().api);
    for (const [method, path] of [['GET', '/'], ['GET', '/retrieve'], ['POST', '/nope'], ['DELETE', '/healthz']] as const) {
      const reply = await call(port, method, path);
      expect(reply.status, `${method} ${path}`).toBe(404);
      expect(reply.json()).toEqual({ error: 'not_found' });
    }
  });
});

// ---- serving the web page ---------------------------------------------------------------

describe('serving the built page', () => {
  let site = '';

  beforeAll(() => {
    const outer = mkdtempSync(join(tmpdir(), 'webscout-site-'));
    cleanup.push(outer);
    site = join(outer, 'dist');
    mkdirSync(join(site, 'assets'), { recursive: true });
    writeFileSync(join(outer, 'secret.txt'), 'TOP-SECRET');
    writeFileSync(join(site, 'index.html'), '<!doctype html><title>WebScout page</title>');
    writeFileSync(join(site, 'assets', 'app.js'), 'console.log(1)');
  });

  it('serves the page and its files, and keeps the API working', async () => {
    const { api, calls } = standIn({ model: 'MiniCPM5-2B' });
    const port = await start(api, site);
    const page = await call(port, 'GET', '/');
    expect(page.status).toBe(200);
    expect(page.text).toContain('WebScout page');
    expect(String(page.headers['content-type'])).toContain('text/html');
    expect((await call(port, 'GET', '/assets/app.js')).status).toBe(200);
    expect((await call(port, 'GET', '/healthz')).json().model).toBe('MiniCPM5-2B');
    expect((await post(port, '/retrieve', { question: 'q' }, { ...JSON_TYPE, origin: `http://127.0.0.1:${port}` })).status).toBe(200);
    expect(calls.retrieve).toHaveLength(1);
  });

  it('still answers 404 as JSON for a file that is not there, and for a POST to the page', async () => {
    const port = await start(standIn().api, site);
    expect((await call(port, 'GET', '/missing.js')).json()).toEqual({ error: 'not_found' });
    expect((await call(port, 'POST', '/', { headers: JSON_TYPE })).status).toBe(404);
  });

  it('does not serve a file outside the folder', async () => {
    const port = await start(standIn().api, site);
    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt']) {
      const reply = await call(port, 'GET', path);
      expect(reply.text, path).not.toContain('TOP-SECRET');
      expect(reply.status, path).toBe(404);
    }
  });

  it('serves nothing when no folder is set', async () => {
    const port = await start(standIn().api);
    expect((await call(port, 'GET', '/index.html')).status).toBe(404);
  });
});

// ---- the real engine, through the server ------------------------------------------------

describe('the real engine over HTTP, with the saved demo pages', () => {
  const deps = { fetcher: new FixtureFetcher(DEMO_PAGES), searchProviders: { wikimedia: new DemoSearchProvider() } };
  const real: EngineApi = {
    model: null,
    retrieve: async (request) => ({ kind: 'response', response: await runRetrieval(request, deps) }),
    answer: async () => emptyAnswer(),
  };

  it('returns the same full result the page gets from the engine inside the browser', async () => {
    const port = await start(real);
    const request = { question: 'What is the peak throughput in Chile?', startUrl: DEMO_URLS.spec };
    const reply = await post(port, '/retrieve', request);
    const body: RetrievalResponse = reply.json();

    expect(reply.status).toBe(200);
    expect(body.abstained).toBe(false);
    expect(body.answer).toBe('640 Gbit/s');
    expect(body.answerType).toBe('table_cell');
    expect(body.evidence[0]?.locator.rowHeader).toBe('Chile');
    expect(body.evidence[0]?.locator.columnHeader).toBe('Peak throughput');
    expect(body.trace.length).toBeGreaterThan(0);
    expect(body.sources.length).toBeGreaterThan(0);

    const direct = await runRetrieval({ question: request.question, startUrl: request.startUrl, options: {} }, deps);
    expect(body).toEqual(JSON.parse(JSON.stringify(direct)));
  });

  it('returns an abstention in full, not an error', async () => {
    const port = await start(real);
    const reply = await post(port, '/retrieve', {
      question: 'What is the peak throughput of the Nimbus Relay in Antarctica?',
      startUrl: DEMO_URLS.spec,
    });
    const body: RetrievalResponse = reply.json();
    expect(reply.status).toBe(200);
    expect(body.abstained).toBe(true);
    expect(body.abstainReason).toBe('no_evidence');
    expect(body.answer).toBeNull();
  });
});
