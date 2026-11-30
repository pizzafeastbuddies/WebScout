import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';
import { checkLLMHealth, OpenAICompatibleLLMAdapter } from '../engine/adapters/openaiCompatible';
import { DuckDuckGoSearchProvider } from '../engine/discovery/providers/duckduckgo';
import { WikimediaSearchProvider } from '../engine/discovery/providers/wikimedia';
import { DirectFetcher } from '../engine/fetch/directFetcher';
import { runRetrieval } from '../engine/run/pipeline';
import { isCorrect, isUnanswerable } from './normalize';

/**
 * Live benchmark. Reads eval/questions.jsonl, runs each question through the real
 * engine against the real web, scores with eval/normalize.ts and writes a report.
 *
 *   npm run eval                       -> eval/results/latest.json
 *   EVAL_OUT=baseline-2026-11-27 npm run eval -> eval/results/baseline-2026-11-27.json
 *   EVAL_IDS=n01,d01 npm run eval      -> only those questions
 *
 * Live pages change, so a score can move slightly between days. Compare runs made
 * on the same day, and keep the report as evidence.
 */

interface Question {
  id: string;
  category: string;
  question: string;
  startUrl?: string;
  accepted: string[];
}

const here = dirname(fileURLToPath(import.meta.url));

it('benchmark', { timeout: 20 * 60_000 }, async () => {
  const only = process.env.EVAL_IDS?.split(',').map((s) => s.trim());
  const questions: Question[] = readFileSync(resolve(here, 'questions.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Question)
    .filter((q) => !only || only.includes(q.id));

  // Optional model. Local model server, or any OpenAI-compatible API such as AMD Token Lab
  // (https://api.tokenlab.amd.com/v1). The key comes from WEBSCOUT_LLM_KEY only: never a file
  // in the repo, never logged.
  const llmUrl = process.env.WEBSCOUT_LLM_URL;
  const llmKey = process.env.WEBSCOUT_LLM_KEY || undefined;
  const modelName = process.env.WEBSCOUT_MODEL ?? 'openbmb/MiniCPM5-2B';
  if (llmUrl) {
    // Fail fast: a wrong key or model name would otherwise look like "the model did not help".
    const health = await checkLLMHealth(llmUrl, { apiKey: llmKey, timeoutMs: 15_000 });
    if (!health.available) {
      throw new Error(`Model endpoint not usable (${health.detail ?? 'no models listed'}). Check WEBSCOUT_LLM_URL and WEBSCOUT_LLM_KEY.`);
    }
    if (!health.models.includes(modelName)) {
      throw new Error(`Model "${modelName}" is not served here. Set WEBSCOUT_MODEL to one of: ${health.models.join(', ')}`);
    }
    console.log(`EVAL model ${modelName} via ${llmUrl}`);
  }
  const llm = llmUrl
    ? new OpenAICompatibleLLMAdapter({
        baseUrl: llmUrl,
        model: modelName,
        apiKey: llmKey,
        timeoutMs: Number(process.env.WEBSCOUT_LLM_TIMEOUT_MS ?? 20_000),
      })
    : undefined;
  const deps = {
    fetcher: new DirectFetcher(),
    searchProviders: { wikimedia: new WikimediaSearchProvider(), duckduckgo: new DuckDuckGoSearchProvider() },
    llm,
  };
  const rows = [];
  // Wikipedia's search API answers HTTP 429 after roughly 9 quick requests. EVAL_PACE_MS
  // spaces questions out so a run measures extraction, not rate limiting. 0 = no pacing.
  const paceMs = Number(process.env.EVAL_PACE_MS ?? 0);
  // Same per-question budget as app/engine-server.ts (24 s minus a 1.5 s margin), so the
  // benchmark measures what the container would do. EVAL_BUDGET_MS=0 turns it off.
  const budgetMs = Number(process.env.EVAL_BUDGET_MS ?? 22_500);

  for (const q of questions) {
    if (paceMs > 0 && rows.length > 0) {
      await new Promise((done) => setTimeout(done, paceMs));
    }
    const started = Date.now();
    const runDeps = budgetMs > 0 ? { ...deps, budget: { now: Date.now, deadline: started + budgetMs } } : deps;
    const response = await runRetrieval({ question: q.question, startUrl: q.startUrl }, runDeps);
    const ms = Date.now() - started;
    const answer = response.answer ?? '';
    rows.push({
      id: q.id,
      category: q.category,
      question: q.question,
      startUrl: q.startUrl ?? null,
      accepted: q.accepted,
      answer,
      pass: isCorrect(answer, q.accepted),
      unanswerable: isUnanswerable(q.accepted),
      confidence: response.confidence,
      abstainReason: response.abstainReason ?? null,
      sourceUrl: response.evidence[0]?.sourceUrl ?? null,
      pagesFetched: response.sources.filter((s) => s.status === 'fetched').length,
      fetchErrors: response.sources.filter((s) => s.status === 'failed').map((s) => s.error ?? 'unknown'),
      // Why a run ended the way it did: the search queries, and the verify / model notes.
      notes: response.trace
        .filter((event) => event.stage === 'discover' || event.stage === 'verify' || event.stage === 'fetch')
        .map((event) => event.detail)
        .slice(-6),
      ms,
    });
  }

  const byCategory: Record<string, { pass: number; total: number }> = {};
  for (const row of rows) {
    const bucket = (byCategory[row.category] ??= { pass: 0, total: 0 });
    bucket.total += 1;
    bucket.pass += row.pass ? 1 : 0;
  }

  const answerable = rows.filter((r) => !r.unanswerable);
  const wrongAnswers = rows.filter((r) => !r.pass && r.answer !== '').length;
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);

  const report = {
    date: new Date().toISOString(),
    paceMs,
    model: llmUrl ? modelName : null,
    budgetMs,
    total: rows.length,
    passed: rows.filter((r) => r.pass).length,
    answerablePassed: answerable.filter((r) => r.pass).length,
    answerableTotal: answerable.length,
    unanswerablePassed: rows.filter((r) => r.unanswerable && r.pass).length,
    unanswerableTotal: rows.length - answerable.length,
    confidentWrong: wrongAnswers,
    medianMs: times[Math.floor(times.length / 2)] ?? 0,
    maxMs: times[times.length - 1] ?? 0,
    byCategory,
    rows,
  };

  const outDir = resolve(here, 'results');
  mkdirSync(outDir, { recursive: true });
  const name = process.env.EVAL_OUT ?? 'latest';
  writeFileSync(resolve(outDir, `${name}.json`), JSON.stringify(report, null, 2) + '\n');

  console.log(`EVAL ${report.passed}/${report.total} passed | answerable ${report.answerablePassed}/${report.answerableTotal} | unanswerable ${report.unanswerablePassed}/${report.unanswerableTotal} | wrong-but-answered ${wrongAnswers} | median ${report.medianMs} ms`);
  for (const [category, value] of Object.entries(byCategory)) {
    console.log(`EVAL   ${category}: ${value.pass}/${value.total}`);
  }
});
