import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';
import type { RetrievalOptions, RetrievalRequest, RetrievalResponse } from '../engine/contract/internal';
import { pathOf, serveStatic } from './staticFiles.ts';

/**
 * The HTTP side of the engine server: the routes, the guard that keeps other websites
 * out, and the JSON shapes. It holds no engine logic. `engine-server.ts` supplies that
 * through `EngineApi`, so this file can be tested with a stand-in.
 *
 *   GET  /healthz   {"status":"ok","service":"webscout-engine","model":"..." or null}
 *   POST /retrieve  {"question", "startUrl"?, "options"?}  ->  the full RetrievalResponse
 *   POST /answer    {"question", "url"?}                   ->  the short answer (contest client)
 *   GET  anything   the built web page, when `staticDir` is set
 *
 * The server listens on this computer only. The web page comes from this same server,
 * so a request from a page must carry this server's own address as its Origin. No other
 * website can use the engine.
 */

export interface AnswerPayload {
  answer: string;
  confidence: number;
  sources: string[];
  abstainReason: string | null;
  timedOut: boolean;
  ms: number;
}

export const emptyAnswer = (extra: Partial<AnswerPayload> = {}): AnswerPayload => ({
  answer: '',
  confidence: 0,
  sources: [],
  abstainReason: null,
  timedOut: false,
  ms: 0,
  ...extra,
});

export type RetrieveResult =
  | { kind: 'response'; response: RetrievalResponse }
  | { kind: 'time_budget' }
  | { kind: 'engine_error' };

export interface EngineApi {
  /** The full result, for the web page. */
  retrieve(request: RetrievalRequest): Promise<RetrieveResult>;
  /** The short result, for the contest client. */
  answer(question: string, url: string | undefined): Promise<AnswerPayload>;
  /** The model in use, or null when the extractive path runs alone. */
  model: string | null;
}

export interface EngineHttpOptions {
  /** A folder with the built web page. When set, GET requests with no other route serve files from it. */
  staticDir?: string;
  /** Receives one line per finished request. It never holds the question or the answer. */
  log?: (line: string) => void;
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

// ---- the guard ----------------------------------------------------------------

/** localhost, 127.0.0.1 and [::1] name this computer. */
export function isLoopbackHost(hostHeader: string): boolean {
  try {
    const { hostname } = new URL(`http://${hostHeader}`);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

export interface Refusal {
  status: number;
  error: string;
}

/**
 * Keeps other websites away from the engine. The server listens on this computer only,
 * but a web page open in the user's browser can still send requests to it.
 *
 *  - The Host must name this computer. That stops DNS rebinding, where another site's
 *    name is pointed at 127.0.0.1.
 *  - A browser sends an Origin on every cross-site request and on every POST. It must be
 *    this server's own address. A request with no Origin (curl, the contest client)
 *    passes: it is not a web page.
 */
export function refuseOutsiders(headers: IncomingHttpHeaders): Refusal | null {
  const host = headers.host;
  if (host !== undefined && !isLoopbackHost(host)) {
    return { status: 403, error: 'forbidden_host' };
  }
  const origin = headers.origin;
  if (origin !== undefined) {
    let own = false;
    try {
      const parsed = new URL(origin);
      own = parsed.protocol === 'http:' && host !== undefined && parsed.host === host.toLowerCase();
    } catch {
      own = false;
    }
    if (!own) {
      return { status: 403, error: 'forbidden_origin' };
    }
  }
  return null;
}

function isJson(contentType: string | undefined): boolean {
  return /^application\/json\s*(;|$)/i.test(contentType ?? '');
}

// ---- reading a request ---------------------------------------------------------

function readBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * Reads the web page's request. Only the three options the page has are kept, and only
 * when they have the right type. The engine clamps their values itself.
 */
export function toRetrievalRequest(value: unknown): RetrievalRequest | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const input = value as Record<string, unknown>;
  const question = typeof input.question === 'string' ? input.question.trim() : '';
  if (!question) {
    return null;
  }
  const startUrl = typeof input.startUrl === 'string' && input.startUrl.trim() ? input.startUrl.trim() : undefined;
  const given = typeof input.options === 'object' && input.options !== null ? (input.options as Record<string, unknown>) : {};
  const options: Partial<RetrievalOptions> = {};
  if (typeof given.maxPages === 'number') {
    options.maxPages = given.maxPages;
  }
  if (typeof given.maxDepth === 'number') {
    options.maxDepth = given.maxDepth;
  }
  if (typeof given.allowSearch === 'boolean') {
    options.allowSearch = given.allowSearch;
  }
  return { question, startUrl, options };
}

// ---- the routes ----------------------------------------------------------------

/** `close` ends the connection after the reply. A refused request is answered before its body is read, so its socket is not reused. */
type Send = (status: number, body: unknown, close?: boolean) => void;

interface Context {
  api: EngineApi;
  options: EngineHttpOptions;
  maxBody: number;
  request: IncomingMessage;
  send: Send;
}

function logLine(context: Context, fields: Record<string, unknown>): void {
  context.options.log?.(JSON.stringify({ at: new Date().toISOString(), ...fields }));
}

async function handleAnswer(context: Context): Promise<void> {
  const { api, request, maxBody, send } = context;
  try {
    const parsed = JSON.parse(await readBody(request, maxBody)) as { question?: unknown; url?: unknown };
    const question = typeof parsed.question === 'string' ? parsed.question.trim() : '';
    const url = typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : undefined;
    if (!question) {
      return send(400, emptyAnswer({ abstainReason: 'no_question' }));
    }
    const payload = await api.answer(question, url);
    logLine(context, { route: 'answer', ms: payload.ms, answered: payload.answer !== '', reason: payload.abstainReason });
    return send(200, payload);
  } catch {
    return send(400, emptyAnswer({ abstainReason: 'bad_request' }));
  }
}

async function handleRetrieve(context: Context): Promise<void> {
  const { api, request, maxBody, send } = context;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBody(request, maxBody));
  } catch {
    return send(400, { error: 'bad_request' });
  }
  const retrievalRequest = toRetrievalRequest(parsed);
  if (!retrievalRequest) {
    return send(400, { error: 'no_question' });
  }
  const started = Date.now();
  const result = await api.retrieve(retrievalRequest);
  const answered = result.kind === 'response' && !result.response.abstained;
  logLine(context, {
    route: 'retrieve',
    ms: Date.now() - started,
    answered,
    reason: result.kind === 'response' ? (result.response.abstainReason ?? null) : result.kind,
  });
  if (result.kind === 'response') {
    return send(200, result.response);
  }
  return send(result.kind === 'time_budget' ? 504 : 500, { error: result.kind });
}

export function createEngineServer(api: EngineApi, options: EngineHttpOptions = {}): Server {
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return createServer((request, response) => {
    const send: Send = (status, body, close = false) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      response.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        ...(close ? { connection: 'close' } : {}),
      });
      response.end(JSON.stringify(body));
    };
    const context: Context = { api, options, maxBody, request, send };

    void (async () => {
      try {
        const refusal = refuseOutsiders(request.headers);
        if (refusal) {
          return send(refusal.status, { error: refusal.error }, true);
        }

        const path = pathOf(request.url ?? '/');
        if (request.method === 'GET' && path === '/healthz') {
          return send(200, { status: 'ok', service: 'webscout-engine', model: api.model });
        }
        if (request.method === 'POST' && (path === '/answer' || path === '/retrieve')) {
          if (!isJson(request.headers['content-type'])) {
            return send(415, { error: 'unsupported_media_type' }, true);
          }
          return await (path === '/answer' ? handleAnswer(context) : handleRetrieve(context));
        }
        if (options.staticDir && (await serveStatic(options.staticDir, request, response))) {
          return;
        }
        return send(404, { error: 'not_found' });
      } catch {
        send(500, { error: 'server_error' });
      }
    })();
  });
}
