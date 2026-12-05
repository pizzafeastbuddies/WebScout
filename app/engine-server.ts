import { resolve } from 'node:path';
import type { RetrievalRequest, RetrievalResponse } from '../engine/contract/internal';
import { OpenAICompatibleLLMAdapter } from '../engine/adapters/openaiCompatible';
import { DuckDuckGoSearchProvider } from '../engine/discovery/providers/duckduckgo';
import { WikimediaSearchProvider } from '../engine/discovery/providers/wikimedia';
import { DirectFetcher } from '../engine/fetch/directFetcher';
import { runRetrieval } from '../engine/run/pipeline';
import { createEngineServer, emptyAnswer, type AnswerPayload, type EngineApi, type RetrieveResult } from './engineHttp.ts';

/**
 * Resident engine server.
 *
 * For the competition container: the grader starts a new process per question, so the
 * engine runs here once and `app.py` is a thin client.
 * For the web page: `npm run web` starts it with WEBSCOUT_STATIC_DIR set. It then serves
 * the built page, and answers the page at /retrieve with the full result.
 *
 * Listens on 127.0.0.1 only; nothing is exposed. The routes and the guard that keeps other
 * websites out are in `engineHttp.ts`.
 *
 *   POST /answer    {"question": "...", "url": "optional"}  ->  {"answer", "confidence", ...}
 *   POST /retrieve  {"question": "...", "startUrl": ...}    ->  the full result, for the web page
 *   GET  /healthz                                            ->  {"status": "ok", "model": ...}
 *
 * It never throws to the caller: any failure becomes an empty answer.
 */

const PORT = Number(process.env.WEBSCOUT_PORT ?? 8765);
const BUDGET_MS = Number(process.env.WEBSCOUT_BUDGET_MS ?? 24_000);
const DEFAULT_MODEL = 'openbmb/MiniCPM5-2B';

// Optional model. Only used when WEBSCOUT_LLM_URL is set; otherwise the extractive path runs alone.
const LLM_URL = process.env.WEBSCOUT_LLM_URL;
const MODEL_NAME = LLM_URL ? (process.env.WEBSCOUT_MODEL ?? DEFAULT_MODEL) : null;

function toPayload(response: RetrievalResponse, ms: number): AnswerPayload {
  if (response.abstained || response.answer === null) {
    return emptyAnswer({ abstainReason: response.abstainReason ?? 'no_evidence', ms });
  }
  const urls = [...new Set(response.evidence.map((item) => item.sourceUrl))];
  return {
    answer: response.answer,
    confidence: response.confidence,
    sources: urls,
    abstainReason: null,
    timedOut: false,
    ms,
  };
}

const deps = {
  fetcher: new DirectFetcher(),
  searchProviders: { wikimedia: new WikimediaSearchProvider(), duckduckgo: new DuckDuckGoSearchProvider() },
  llm:
    LLM_URL && MODEL_NAME
      ? new OpenAICompatibleLLMAdapter({
          baseUrl: LLM_URL,
          model: MODEL_NAME,
          apiKey: process.env.WEBSCOUT_LLM_KEY,
          timeoutMs: Number(process.env.WEBSCOUT_LLM_TIMEOUT_MS ?? 12_000),
        })
      : undefined,
};

async function retrieve(request: RetrievalRequest): Promise<RetrieveResult> {
  const started = Date.now();
  // The engine stops reading pages and limits the model to stay inside this deadline,
  // returning what it found. The timer below stays as a last-resort backstop.
  const runBudget = { now: Date.now, deadline: started + BUDGET_MS - 1_500 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const backstop = new Promise<RetrieveResult>((done) => {
    timer = setTimeout(() => done({ kind: 'time_budget' }), BUDGET_MS);
  });
  const run = runRetrieval(request, { ...deps, budget: runBudget }).then(
    (response): RetrieveResult => ({ kind: 'response', response }),
    (): RetrieveResult => ({ kind: 'engine_error' }),
  );
  try {
    return await Promise.race([run, backstop]);
  } finally {
    clearTimeout(timer);
  }
}

async function answer(question: string, url: string | undefined): Promise<AnswerPayload> {
  const started = Date.now();
  const result = await retrieve({ question, startUrl: url });
  const ms = Date.now() - started;
  if (result.kind === 'response') {
    return toPayload(result.response, ms);
  }
  if (result.kind === 'time_budget') {
    return emptyAnswer({ abstainReason: 'time_budget', timedOut: true, ms: BUDGET_MS });
  }
  return emptyAnswer({ abstainReason: 'engine_error', ms });
}

const api: EngineApi = { retrieve, answer, model: MODEL_NAME };
const staticDir = process.env.WEBSCOUT_STATIC_DIR ? resolve(process.env.WEBSCOUT_STATIC_DIR) : undefined;
const server = createEngineServer(api, { staticDir, log: (line) => console.log(line) });

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    JSON.stringify({ at: new Date().toISOString(), event: 'listening', port: PORT, budgetMs: BUDGET_MS, page: staticDir !== undefined }),
  );
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
