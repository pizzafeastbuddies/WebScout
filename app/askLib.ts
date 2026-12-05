import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Logic for `npm run ask`: start the engine, ask one question, print the answer and
 * its sources, stop the engine.
 *
 * `ask.ts` is the launcher. This file is separate so a test can import it without
 * running anything. It uses only Node's own modules, so it needs no new package and
 * no download. The engine runs from the bundle that `npm run build:server` writes.
 */

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BUNDLE = resolve(ROOT, 'dist-server', 'engine-server.mjs');

export const TOKEN_LAB_URL = 'https://api.tokenlab.amd.com/v1';
export const TOKEN_LAB_MODEL = 'MiniCPM5-2B';
export const SAMPLE_QUESTION = 'Who painted the Mona Lisa?';

const START_WAIT_MS = 10_000;
/** The engine stops itself at 24 s and answers "no answer", so this is only a backstop. */
const ANSWER_WAIT_MS = 40_000;
const MODEL_CHECK_MS = 10_000;

export const USAGE = `Ask WebScout a question from the command line.

  npm run ask -- "Who painted the Mona Lisa?"

Options:
  --url <page>   read only this page (it must start with http:// or https://)
  --no-model     do not use a language model, even if a key is set
  --help         show this text

Leave the question out to try a sample question.

To turn the model on, set WEBSCOUT_LLM_KEY. With only a key, AMD Token Lab is used.
To use another endpoint, also set WEBSCOUT_LLM_URL and WEBSCOUT_MODEL.
`;

// ---- reading the command line ------------------------------------------------

export interface AskOptions {
  question: string;
  /** True when no question was typed and the sample question is used. */
  usedSample: boolean;
  startUrl?: string;
  noModel: boolean;
  help: boolean;
  /** A plain-words message when the command line cannot be used. */
  problem?: string;
}

function isHttpUrl(text: string): boolean {
  try {
    const { protocol } = new URL(text);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function parseArgs(argv: readonly string[]): AskOptions {
  const words: string[] = [];
  let urlText: string | undefined;
  let noModel = false;
  let help = false;
  let problem: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-model') {
      noModel = true;
    } else if (arg === '--url') {
      urlText = argv[index + 1] ?? '';
      index += 1;
    } else if (arg.startsWith('--url=')) {
      urlText = arg.slice('--url='.length);
    } else if (arg.startsWith('--')) {
      problem ??= `I do not know the option ${arg}.`;
    } else {
      words.push(arg);
    }
  }

  let startUrl: string | undefined;
  if (urlText !== undefined) {
    if (isHttpUrl(urlText)) {
      startUrl = urlText;
    } else {
      problem ??= '--url needs a page address that starts with http:// or https://';
    }
  }

  const typed = words.join(' ').trim();
  return { question: typed || SAMPLE_QUESTION, usedSample: typed === '', startUrl, noModel, help, problem };
}

// ---- choosing the model ------------------------------------------------------

export interface ModelChoice {
  use: boolean;
  url?: string;
  model?: string;
  /** What the person sees on the "Model:" line. Never holds a key. */
  label: string;
  /** One extra line, shown when it helps. */
  hint?: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'your endpoint';
  }
}

/**
 * The model is optional. It turns on when a URL or a key is set.
 * A key alone means AMD Token Lab, which is what the README uses.
 */
export function chooseModel(env: NodeJS.ProcessEnv, noModel: boolean): ModelChoice {
  if (noModel) {
    return { use: false, label: 'none (you asked for no model)' };
  }
  const url = env.WEBSCOUT_LLM_URL?.trim();
  const key = env.WEBSCOUT_LLM_KEY?.trim();
  const named = env.WEBSCOUT_MODEL?.trim() || undefined;

  if (url) {
    return { use: true, url, model: named, label: `${named ?? 'the default model'} at ${hostOf(url)}` };
  }
  if (key) {
    const model = named ?? TOKEN_LAB_MODEL;
    return { use: true, url: TOKEN_LAB_URL, model, label: `${model} at AMD Token Lab` };
  }
  return {
    use: false,
    label: 'none (no key is set, so answers are weaker)',
    hint: 'Set WEBSCOUT_LLM_KEY to turn the model on. The README shows how.',
  };
}

/** Asks the endpoint for its model list. Returns a plain-words problem, or null when all is well. */
export async function checkModel(
  baseUrl: string,
  apiKey: string | undefined,
  model: string | undefined,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = MODEL_CHECK_MS,
): Promise<string | null> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      return `the key was not accepted (HTTP ${response.status})`;
    }
    if (!response.ok) {
      return `the endpoint answered HTTP ${response.status}`;
    }
    if (!model) {
      return null;
    }
    const body = (await response.json()) as { data?: unknown };
    const ids = Array.isArray(body.data)
      ? body.data.map((item: { id?: unknown }) => item?.id).filter((id): id is string => typeof id === 'string')
      : [];
    return ids.length > 0 && !ids.includes(model) ? `the model "${model}" is not on that endpoint` : null;
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError'
      ? 'the endpoint did not answer in time'
      : 'the endpoint could not be reached';
  }
}

// ---- showing the result ------------------------------------------------------

export interface EnginePayload {
  answer: string;
  sources: string[];
  abstainReason: string | null;
  timedOut: boolean;
  ms: number;
}

/** Reads the engine's reply. Returns null when it is not the shape the engine server sends. */
export function toPayload(value: unknown): EnginePayload | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.answer !== 'string') {
    return null;
  }
  return {
    answer: record.answer,
    sources: Array.isArray(record.sources) ? record.sources.filter((item): item is string => typeof item === 'string') : [],
    abstainReason: typeof record.abstainReason === 'string' ? record.abstainReason : null,
    timedOut: record.timedOut === true,
    ms: typeof record.ms === 'number' ? record.ms : 0,
  };
}

const REASONS: Record<string, string> = {
  no_evidence: 'The pages I read do not hold a good answer.',
  contradictory_evidence: 'The pages disagree with each other, so I will not guess.',
  no_sources: 'I found no pages to read.',
  fetch_failed: 'I could not open any page.',
  time_budget: 'I ran out of time.',
  engine_error: 'The engine hit an error.',
};

export function row(label: string, value: string): string {
  return (label ? `${label}:` : '').padEnd(10) + value + '\n';
}

export function formatAnswer(payload: EnginePayload): string {
  const time = row('Time', `${(payload.ms / 1000).toFixed(1)} s`);
  if (payload.answer.trim() === '') {
    return row('Answer', 'not sure') + row('Why', REASONS[payload.abstainReason ?? ''] ?? 'I have no answer.') + time;
  }
  const label = payload.sources.length === 1 ? 'Source' : 'Sources';
  const sources = payload.sources.map((source, index) => row(index === 0 ? label : '', source)).join('');
  return row('Answer', payload.answer) + sources + time;
}

// ---- running the engine ------------------------------------------------------

export interface Engine {
  child: ChildProcess;
  /** The last lines the engine wrote to its error output. */
  stderr: () => string;
  /** True when the engine ended, or could not start. */
  gone: () => boolean;
  /** Settles when the engine has ended and its output is fully read. */
  closed: Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Asks the system for a free port on this computer only. A preferred port is used when it is free. */
export function freePort(preferred?: number): Promise<number> {
  const listenOn = (wanted: number) =>
    new Promise<number>((done, fail) => {
      const probe = createServer();
      probe.once('error', fail);
      probe.listen(wanted, '127.0.0.1', () => {
        const address = probe.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        probe.close(() => (port ? done(port) : fail(new Error('no free port'))));
      });
    });
  return preferred ? listenOn(preferred).catch(() => listenOn(0)) : listenOn(0);
}

export function startEngine(bundle: string, env: NodeJS.ProcessEnv): Engine {
  const child = spawn(process.execPath, [bundle], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  let failed = false;
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-1500);
  });
  child.on('error', (error) => {
    failed = true;
    stderr += `\n${error.message}`;
  });
  const closed = new Promise<void>((done) => child.once('close', () => done()));
  return {
    child,
    stderr: () => stderr.trim(),
    gone: () => failed || child.exitCode !== null || child.signalCode !== null,
    closed,
  };
}

export async function waitUntilReady(base: string, engine: Engine, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !engine.gone()) {
    try {
      const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) {
        return true;
      }
    } catch {
      // Not listening yet. Try again.
    }
    await sleep(100);
  }
  return false;
}

async function askEngine(base: string, question: string, startUrl: string | undefined, waitMs: number): Promise<EnginePayload> {
  const response = await fetch(`${base}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question, url: startUrl }),
    signal: AbortSignal.timeout(waitMs),
  });
  const payload = toPayload(await response.json());
  if (!payload) {
    throw new Error('The engine sent a reply I could not read.');
  }
  return payload;
}

export async function stopEngine(engine: Engine): Promise<void> {
  if (engine.gone()) {
    return;
  }
  const ended = new Promise<void>((done) => engine.child.once('exit', () => done()));
  engine.child.kill();
  await Promise.race([ended, sleep(2_000)]);
  if (!engine.gone()) {
    engine.child.kill('SIGKILL');
  }
}

function explain(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'The engine took too long to answer.';
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}

// ---- the model, and the engine's settings -----------------------------------------

/**
 * Picks the model, checks its endpoint, and prints the "Model:" line. When the check
 * fails it says why and goes on without the model.
 */
export async function prepareModel(
  env: NodeJS.ProcessEnv,
  noModel: boolean,
  deps: Pick<Deps, 'fetchModel' | 'modelCheckMs'>,
  out: (text: string) => void,
): Promise<ModelChoice> {
  let model = chooseModel(env, noModel);
  if (model.use && model.url) {
    const problem = await checkModel(model.url, env.WEBSCOUT_LLM_KEY?.trim(), model.model, deps.fetchModel, deps.modelCheckMs);
    if (problem) {
      out(`Model check failed: ${problem}.\n`);
      model = { use: false, label: 'none (the check failed, so answers are weaker)' };
    }
  }
  out(row('Model', model.label));
  if (model.hint) {
    out(row('', model.hint));
  }
  return model;
}

/**
 * The environment for the engine process: this one's, plus the port and the model.
 * When no model is used, an endpoint left in the environment is removed, so the
 * engine does not turn it on by itself.
 */
export function engineSettings(
  env: NodeJS.ProcessEnv,
  model: ModelChoice,
  port: number,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const settings: NodeJS.ProcessEnv = { ...env, ...extra, WEBSCOUT_PORT: String(port) };
  if (model.use && model.url) {
    settings.WEBSCOUT_LLM_URL = model.url;
    if (model.model) {
      settings.WEBSCOUT_MODEL = model.model;
    }
  } else {
    delete settings.WEBSCOUT_LLM_URL;
  }
  return settings;
}

// ---- the whole command -------------------------------------------------------

export interface Deps {
  /** Where text goes. Defaults to the terminal. */
  out?: (text: string) => void;
  /** The engine file to run. Defaults to `dist-server/engine-server.mjs`. */
  bundle?: string;
  /** Used for the model check only. Defaults to the global `fetch`. */
  fetchModel?: typeof fetch;
  startWaitMs?: number;
  answerWaitMs?: number;
  modelCheckMs?: number;
}

/**
 * Returns the exit code: 0 for an answer or a plain "not sure", 1 when the engine
 * could not be used, 2 when the command line is wrong.
 */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, deps: Deps = {}): Promise<number> {
  const out = deps.out ?? ((text: string) => void process.stdout.write(text));
  const options = parseArgs(argv);

  if (options.help) {
    out(USAGE);
    return 0;
  }
  if (options.problem) {
    out(`${options.problem}\n\n${USAGE}`);
    return 2;
  }

  const bundle = deps.bundle ?? env.WEBSCOUT_BUNDLE ?? DEFAULT_BUNDLE;
  if (!existsSync(bundle)) {
    out(`I cannot find the engine file: ${bundle}\nBuild it first with: npm run build:server\n`);
    return 1;
  }

  out(row('Question', options.question));

  const model = await prepareModel(env, options.noModel, deps, out);

  const port = await freePort();
  const engine = startEngine(bundle, engineSettings(env, model, port));
  // If this program is stopped from outside, do not leave the engine running.
  const onExit = () => engine.child.kill();
  const onInterrupt = () => process.exit(130);
  process.once('exit', onExit);
  process.once('SIGINT', onInterrupt);

  try {
    const base = `http://127.0.0.1:${port}`;
    if (!(await waitUntilReady(base, engine, deps.startWaitMs ?? START_WAIT_MS))) {
      // A crashed engine may still be handing over its last words.
      await Promise.race([engine.closed, sleep(500)]);
      const why = engine.stderr();
      out(`The engine did not start.${why ? `\n${why}` : ''}\n`);
      return 1;
    }
    out('Working. This can take up to 25 seconds.\n\n');
    const payload = await askEngine(base, options.question, options.startUrl, deps.answerWaitMs ?? ANSWER_WAIT_MS);
    out(formatAnswer(payload));
    if (options.usedSample) {
      out('\nTip: ask your own question with: npm run ask -- "your question"\n');
    }
    return 0;
  } catch (error) {
    out(`${explain(error)}\n`);
    return 1;
  } finally {
    process.off('exit', onExit);
    process.off('SIGINT', onInterrupt);
    await stopEngine(engine);
  }
}
