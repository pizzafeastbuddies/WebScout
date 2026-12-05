import { describe, expect, it } from 'vitest';
import { DEMO_URLS } from './demoFixtures';
import { checkEngine, describeEngine, EngineServerError, runQuery } from './engineClient';

/**
 * A smoke test over the exact path the interface takes.
 *
 * The engine has its own exhaustive suite; what this covers is the wiring between
 * the components and the engine — dependency selection, the demo source set, and
 * the three outcomes the UI has to render (a table cell, a structured value, and a
 * correct abstention). It runs with no network, like everything else here.
 */
describe('engineClient (demo sources)', () => {
  it('answers a table question with the cell value', async () => {
    const response = await runQuery(
      { question: 'What is the peak throughput in Chile?', startUrl: DEMO_URLS.spec },
      'demo',
    );

    expect(response.abstained).toBe(false);
    expect(response.answerType).toBe('table_cell');
    expect(response.answer).toBe('640 Gbit/s');
    expect(response.evidence[0]?.locator.rowHeader).toBe('Chile');
    expect(response.evidence[0]?.locator.columnHeader).toBe('Peak throughput');
  });

  it('finds a version with no start URL, by discovering the saved pages first', async () => {
    const response = await runQuery({ question: 'What version is the Nimbus Relay?' }, 'demo');

    expect(response.abstained).toBe(false);
    expect(response.answer).toBe('4.2.1');
    // Discovery ran, so sources were found by search rather than being supplied.
    expect(response.sources.some((source) => source.via === 'search')).toBe(true);
  });

  it('abstains rather than answering a question the saved pages do not address', async () => {
    const response = await runQuery(
      { question: 'What is the peak throughput of the Nimbus Relay in Antarctica?', startUrl: DEMO_URLS.spec },
      'demo',
    );

    expect(response.abstained).toBe(true);
    expect(response.abstainReason).toBe('no_evidence');
    expect(response.answer).toBeNull();
  });

  it('never throws, whatever it is asked', async () => {
    await expect(runQuery({ question: '' }, 'demo')).resolves.toBeDefined();
    await expect(runQuery({ question: '???', startUrl: 'not-a-url' }, 'demo')).resolves.toBeDefined();
  });
});

// ---- the engine server ---------------------------------------------------------------

function reply(status: number, body: unknown, type = 'application/json'): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });
}

function stub(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(String(input), init))) as typeof fetch;
}

function failing(error: unknown): typeof fetch {
  return (() => Promise.reject(error)) as typeof fetch;
}

const GOOD = { question: 'q', answer: '42', answerType: 'number', confidence: 0.9, abstained: false, evidence: [], sources: [], trace: [] };

describe('runQuery in engine mode (stand-in server)', () => {
  it('posts the request as JSON to /retrieve and returns the response', async () => {
    const seen: { url?: string; method?: string; type?: string | null; body?: unknown } = {};
    const fetchImpl = stub((url, init) => {
      seen.url = url;
      seen.method = init?.method;
      seen.type = new Headers(init?.headers).get('content-type');
      seen.body = JSON.parse(String(init?.body));
      return reply(200, GOOD);
    });
    const request = { question: 'What?', startUrl: 'https://example.org/p', options: { maxPages: 3 } };

    const response = await runQuery(request, 'engine', { fetchImpl });

    expect(response.answer).toBe('42');
    expect(seen).toEqual({ url: '/retrieve', method: 'POST', type: 'application/json', body: request });
  });

  it('uses the address it is given', async () => {
    let url = '';
    const fetchImpl = stub((address) => {
      url = address;
      return reply(200, GOOD);
    });
    await runQuery({ question: 'q' }, 'engine', { baseUrl: 'http://127.0.0.1:9', fetchImpl });
    expect(url).toBe('http://127.0.0.1:9/retrieve');
  });

  it('says the engine is not reachable when there is no server', async () => {
    const error = await runQuery({ question: 'q' }, 'engine', { fetchImpl: failing(new TypeError('Failed to fetch')) }).catch((e) => e);
    expect(error).toBeInstanceOf(EngineServerError);
    expect(error.message).toContain('npm run web');
  });

  it('says it took too long when the request times out', async () => {
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    const error = await runQuery({ question: 'q' }, 'engine', { fetchImpl: failing(timeout) }).catch((e) => e);
    expect(error).toBeInstanceOf(EngineServerError);
    expect(error.message).toContain('too long');
  });

  it('gives a plain message for each error the server can send', async () => {
    const expected: Array<[number, string]> = [
      [400, 'could not use that question'],
      [403, 'would not talk to this page'],
      [500, 'hit an error'],
      [504, 'too long'],
      [502, 'HTTP 502'],
    ];
    for (const [status, words] of expected) {
      const error = await runQuery({ question: 'q' }, 'engine', { fetchImpl: stub(() => reply(status, { error: 'x' })) }).catch((e) => e);
      expect(error, String(status)).toBeInstanceOf(EngineServerError);
      expect(error.message, String(status)).toContain(words);
    }
  });

  it('refuses a reply that is not a result: a web page, or JSON of the wrong shape', async () => {
    for (const fetchImpl of [
      stub(() => reply(200, '<!doctype html><title>x</title>', 'text/html')),
      stub(() => reply(200, { ok: true })),
      stub(() => reply(200, { ...GOOD, evidence: 'none' })),
      stub(() => reply(200, 'null')),
    ]) {
      const error = await runQuery({ question: 'q' }, 'engine', { fetchImpl }).catch((e) => e);
      expect(error).toBeInstanceOf(EngineServerError);
      expect(error.message).toContain('could not read');
    }
  });

  it('accepts an abstention', async () => {
    const abstained = { ...GOOD, answer: null, abstained: true, abstainReason: 'no_evidence' };
    const response = await runQuery({ question: 'q' }, 'engine', { fetchImpl: stub(() => reply(200, abstained)) });
    expect(response.abstained).toBe(true);
    expect(response.answer).toBeNull();
  });
});

describe('checkEngine', () => {
  it('finds the engine and its model', async () => {
    const fetchImpl = stub(() => reply(200, { status: 'ok', service: 'webscout-engine', model: 'MiniCPM5-2B' }));
    expect(await checkEngine({ fetchImpl })).toEqual({ state: 'connected', model: 'MiniCPM5-2B' });
  });

  it('finds the engine when it has no model', async () => {
    const fetchImpl = stub(() => reply(200, { status: 'ok', service: 'webscout-engine', model: null }));
    expect(await checkEngine({ fetchImpl })).toEqual({ state: 'connected', model: null });
  });

  it('asks /healthz', async () => {
    let url = '';
    await checkEngine({
      baseUrl: 'http://127.0.0.1:9',
      fetchImpl: stub((address) => {
        url = address;
        return reply(200, {});
      }),
    });
    expect(url).toBe('http://127.0.0.1:9/healthz');
  });

  it('says offline for everything that is not the engine, and never throws', async () => {
    const cases: Array<[string, typeof fetch]> = [
      ['the Vite dev server answers with the page', stub(() => reply(200, '<!doctype html>', 'text/html'))],
      ['nginx answers with "ok"', stub(() => reply(200, 'ok\n', 'text/plain'))],
      ['JSON without the engine marker', stub(() => reply(200, { status: 'ok' }))],
      ['an HTTP error', stub(() => reply(503, { error: 'x' }))],
      ['no server', failing(new TypeError('Failed to fetch'))],
    ];
    for (const [label, fetchImpl] of cases) {
      expect(await checkEngine({ fetchImpl }), label).toEqual({ state: 'offline' });
    }
  });
});

describe('describeEngine', () => {
  it('says what is going on in each state', () => {
    expect(describeEngine({ state: 'checking' })).toContain('Looking');
    expect(describeEngine({ state: 'connected', model: 'MiniCPM5-2B' })).toBe('Connected · model MiniCPM5-2B');
    expect(describeEngine({ state: 'connected', model: null })).toBe('Connected · no model');
    expect(describeEngine({ state: 'offline' })).toContain('npm run web');
  });
});
