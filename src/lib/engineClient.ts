import type { EngineDeps, RetrievalRequest, RetrievalResponse } from '../../engine/contract/internal';
import type { SearchProvider } from '../../engine/discovery/search';
import { DuckDuckGoSearchProvider } from '../../engine/discovery/providers/duckduckgo';
import { WikimediaSearchProvider } from '../../engine/discovery/providers/wikimedia';
import { DirectFetcher } from '../../engine/fetch/directFetcher';
import { FixtureFetcher } from '../../engine/fetch/fixtureFetcher';
import { runRetrieval } from '../../engine/run/pipeline';
import { DEMO_PAGES, DemoSearchProvider } from './demoFixtures';

/**
 * The API boundary between the UI and the engine.
 *
 * The UI knows about exactly two operations: pick a source mode, run a request. It
 * knows nothing about how retrieval works. A run goes one of two ways:
 *
 *   - `demo` and `live` run the engine inside the browser, with a different set of
 *     dependencies each (below);
 *   - `engine` sends the request to the engine server that gave out this page
 *     (`npm run web`) and gets the same `RetrievalResponse` back. That server runs on
 *     Node, so no browser rules apply to it, and it can use a language model with a
 *     key that never reaches the browser.
 *
 * Either way the components receive the same response and do not change.
 */

export type SourceMode = 'live' | 'demo' | 'engine';

/**
 * Which dependency set a browser run uses.
 *
 * `live` reads the real web with the browser's own `fetch`, which is bound by CORS:
 * hosts that send CORS headers (Wikimedia among them) work, most do not, and a
 * blocked site is reported as a failed source rather than an error. `demo` reads
 * the saved snapshots and needs no network whatsoever.
 */
function createDeps(mode: Exclude<SourceMode, 'engine'>): EngineDeps {
  if (mode === 'demo') {
    return {
      fetcher: new FixtureFetcher(DEMO_PAGES),
      searchProviders: { wikimedia: new DemoSearchProvider() },
    };
  }

  const searchProviders: Record<string, SearchProvider> = {
    wikimedia: new WikimediaSearchProvider(),
    duckduckgo: new DuckDuckGoSearchProvider(),
  };

  return { fetcher: new DirectFetcher(), searchProviders };
}

// ---- the engine server -----------------------------------------------------------

/** What the page knows about the engine server that gave it out. */
export type EngineStatus =
  | { state: 'checking' }
  | { state: 'connected'; model: string | null }
  | { state: 'offline' };

/** A failure of the engine server. The message is written for the person using the page. */
export class EngineServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineServerError';
  }
}

export interface EngineCallOptions {
  /** Where the engine server is. Empty means the address this page came from. */
  baseUrl?: string;
  /** Replaces the browser's `fetch`. For tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** The server stops itself at 24 s, so this only guards against a server that never answers. */
const RUN_TIMEOUT_MS = 35_000;
const CHECK_TIMEOUT_MS = 2_000;

const NOT_REACHABLE = 'The engine is not reachable from this page. Run npm run web, then open the address it prints.';
const TOO_SLOW = 'The engine took too long to answer. Try again with fewer pages to read, or give it a start page.';
const UNREADABLE = 'The engine sent a reply this page could not read. Try again.';

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function messageForStatus(status: number): string {
  switch (status) {
    case 400:
      return 'The engine could not use that question. Check it and try again.';
    case 403:
      return 'The engine would not talk to this page. Open the page from the address that npm run web prints.';
    case 504:
      return TOO_SLOW;
    case 500:
      return 'The engine hit an error while it was working. Try again.';
    default:
      return `The engine answered with an error (HTTP ${status}). Try again.`;
  }
}

/** Checks the shape the page relies on. A page that is not the engine's (nginx, Vite) does not pass. */
function looksLikeResponse(value: unknown): value is RetrievalResponse {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.question === 'string' &&
    typeof record.abstained === 'boolean' &&
    (record.answer === null || typeof record.answer === 'string') &&
    Array.isArray(record.evidence) &&
    Array.isArray(record.sources) &&
    Array.isArray(record.trace)
  );
}

/** Asks the engine server whether it is there. Never throws. */
export async function checkEngine(options: EngineCallOptions = {}): Promise<EngineStatus> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${options.baseUrl ?? ''}/healthz`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? CHECK_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { state: 'offline' };
    }
    const body: unknown = await response.json();
    if (typeof body === 'object' && body !== null && (body as Record<string, unknown>).service === 'webscout-engine') {
      const model = (body as Record<string, unknown>).model;
      return { state: 'connected', model: typeof model === 'string' ? model : null };
    }
    return { state: 'offline' };
  } catch {
    // No server, a server that is not the engine, or a reply that is not JSON.
    return { state: 'offline' };
  }
}

/** The words under "The local engine" in the source list. */
export function describeEngine(status: EngineStatus): string {
  switch (status.state) {
    case 'checking':
      return 'Looking for the engine…';
    case 'connected':
      return status.model ? `Connected · model ${status.model}` : 'Connected · no model';
    case 'offline':
      return 'Not available here. Run npm run web and open its address';
  }
}

async function runOnEngine(request: RetrievalRequest, options: EngineCallOptions): Promise<RetrievalResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${options.baseUrl ?? ''}/retrieve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(options.timeoutMs ?? RUN_TIMEOUT_MS),
    });
  } catch (error) {
    throw new EngineServerError(isTimeout(error) ? TOO_SLOW : NOT_REACHABLE);
  }
  if (!response.ok) {
    throw new EngineServerError(messageForStatus(response.status));
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new EngineServerError(UNREADABLE);
  }
  if (!looksLikeResponse(body)) {
    throw new EngineServerError(UNREADABLE);
  }
  return body;
}

export async function runQuery(
  request: RetrievalRequest,
  mode: SourceMode,
  options: EngineCallOptions = {},
): Promise<RetrievalResponse> {
  if (mode === 'engine') {
    return runOnEngine(request, options);
  }
  return runRetrieval(request, createDeps(mode));
}
