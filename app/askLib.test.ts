import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  checkModel,
  chooseModel,
  formatAnswer,
  main,
  parseArgs,
  SAMPLE_QUESTION,
  TOKEN_LAB_MODEL,
  TOKEN_LAB_URL,
  toPayload,
  USAGE,
  type Deps,
} from './askLib.ts';

const FAKE_ENGINE = fileURLToPath(new URL('./testdata/fakeEngine.mjs', import.meta.url));

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(String(input), init))) as typeof fetch;
}

const MODEL_LIST = { data: [{ id: 'MiniCPM5-2B' }, { id: 'my-model' }] };

describe('parseArgs', () => {
  it('joins loose words into the question', () => {
    const options = parseArgs(['Who', 'painted', 'the', 'Mona', 'Lisa?']);
    expect(options.question).toBe('Who painted the Mona Lisa?');
    expect(options.usedSample).toBe(false);
    expect(options.problem).toBeUndefined();
  });

  it('uses the sample question when none is typed', () => {
    expect(parseArgs([])).toMatchObject({ question: SAMPLE_QUESTION, usedSample: true });
    expect(parseArgs(['--no-model'])).toMatchObject({ question: SAMPLE_QUESTION, usedSample: true, noModel: true });
  });

  it('reads --url in both spellings, before or after the question', () => {
    expect(parseArgs(['two words', '--url', 'https://example.org/a']).startUrl).toBe('https://example.org/a');
    expect(parseArgs(['--url=https://example.org/a', 'two words']).startUrl).toBe('https://example.org/a');
  });

  it('rejects a --url that is not a web address', () => {
    for (const bad of [['--url', 'ftp://example.org'], ['--url'], ['--url', 'not a url'], ['--url=']]) {
      expect(parseArgs(['two words', ...bad]).problem).toContain('--url');
    }
  });

  it('rejects an unknown option and names it', () => {
    expect(parseArgs(['two words', '--bogus']).problem).toBe('I do not know the option --bogus.');
  });

  it('asks for help with --help or -h', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
    expect(parseArgs(['two words']).help).toBe(false);
  });
});

describe('chooseModel', () => {
  it('stays off when no URL and no key are set, and says how to turn it on', () => {
    const choice = chooseModel({}, false);
    expect(choice.use).toBe(false);
    expect(choice.label).toContain('no key is set');
    expect(choice.hint).toContain('WEBSCOUT_LLM_KEY');
  });

  it('uses AMD Token Lab when only a key is set', () => {
    const choice = chooseModel({ WEBSCOUT_LLM_KEY: 'secret-key-xyz' }, false);
    expect(choice).toMatchObject({ use: true, url: TOKEN_LAB_URL, model: TOKEN_LAB_MODEL });
    expect(choice.label).toBe('MiniCPM5-2B at AMD Token Lab');
    expect(JSON.stringify(choice)).not.toContain('secret-key-xyz');
  });

  it('lets WEBSCOUT_MODEL pick another model on Token Lab', () => {
    const choice = chooseModel({ WEBSCOUT_LLM_KEY: 'k', WEBSCOUT_MODEL: 'Qwen3.8-27B' }, false);
    expect(choice).toMatchObject({ use: true, url: TOKEN_LAB_URL, model: 'Qwen3.8-27B' });
  });

  it('uses the URL it is given, and shows only the host', () => {
    const choice = chooseModel({ WEBSCOUT_LLM_URL: 'https://user:pw@example.org/v1?token=abc', WEBSCOUT_MODEL: 'my-model' }, false);
    expect(choice).toMatchObject({ use: true, url: 'https://user:pw@example.org/v1?token=abc', model: 'my-model' });
    expect(choice.label).toBe('my-model at example.org');
  });

  it('is switched off by --no-model, whatever else is set', () => {
    const choice = chooseModel({ WEBSCOUT_LLM_URL: 'https://example.org/v1', WEBSCOUT_LLM_KEY: 'k' }, true);
    expect(choice.use).toBe(false);
  });
});

describe('checkModel', () => {
  it('asks the /models list with the key and accepts a listed model', async () => {
    const seen: { url?: string; auth?: string | null } = {};
    const fetchImpl = stubFetch((url, init) => {
      seen.url = url;
      seen.auth = new Headers(init?.headers).get('authorization');
      return jsonReply(200, MODEL_LIST);
    });
    expect(await checkModel('https://example.org/v1/', 'k-123', 'MiniCPM5-2B', fetchImpl)).toBeNull();
    expect(seen).toEqual({ url: 'https://example.org/v1/models', auth: 'Bearer k-123' });
  });

  it('sends no authorization header when there is no key', async () => {
    let auth: string | null = 'unset';
    const fetchImpl = stubFetch((_url, init) => {
      auth = new Headers(init?.headers).get('authorization');
      return jsonReply(200, MODEL_LIST);
    });
    expect(await checkModel('https://example.org/v1', undefined, undefined, fetchImpl)).toBeNull();
    expect(auth).toBeNull();
  });

  it('says when the key is not accepted', async () => {
    const fetchImpl = stubFetch(() => jsonReply(401, {}));
    expect(await checkModel('https://example.org/v1', 'bad', 'MiniCPM5-2B', fetchImpl)).toBe('the key was not accepted (HTTP 401)');
  });

  it('says when the endpoint fails', async () => {
    const fetchImpl = stubFetch(() => jsonReply(500, {}));
    expect(await checkModel('https://example.org/v1', 'k', 'MiniCPM5-2B', fetchImpl)).toBe('the endpoint answered HTTP 500');
  });

  it('says when the model is not on the endpoint', async () => {
    const fetchImpl = stubFetch(() => jsonReply(200, MODEL_LIST));
    expect(await checkModel('https://example.org/v1', 'k', 'nope', fetchImpl)).toBe('the model "nope" is not on that endpoint');
  });

  it('does not judge the model name when none is given', async () => {
    const fetchImpl = stubFetch(() => jsonReply(200, { data: [{ id: 'other' }] }));
    expect(await checkModel('https://example.org/v1', 'k', undefined, fetchImpl)).toBeNull();
  });

  it('says when the endpoint cannot be reached or is too slow', async () => {
    const down = stubFetch(() => Promise.reject(new TypeError('fetch failed')));
    expect(await checkModel('https://example.org/v1', 'k', 'MiniCPM5-2B', down)).toBe('the endpoint could not be reached');

    const slow = stubFetch(() => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      return Promise.reject(error);
    });
    expect(await checkModel('https://example.org/v1', 'k', 'MiniCPM5-2B', slow)).toBe('the endpoint did not answer in time');
  });
});

describe('toPayload and formatAnswer', () => {
  it('reads the engine reply and fills what is missing', () => {
    expect(toPayload({ answer: 'x' })).toEqual({ answer: 'x', sources: [], abstainReason: null, timedOut: false, ms: 0 });
    expect(toPayload({ answer: 'x', sources: ['a', 3, 'b'], abstainReason: 'no_evidence', timedOut: true, ms: 5 })).toEqual({
      answer: 'x',
      sources: ['a', 'b'],
      abstainReason: 'no_evidence',
      timedOut: true,
      ms: 5,
    });
  });

  it('refuses a reply that is not an answer', () => {
    expect(toPayload(null)).toBeNull();
    expect(toPayload('text')).toBeNull();
    expect(toPayload({ sources: [] })).toBeNull();
  });

  it('prints an answer with one source', () => {
    const text = formatAnswer({ answer: 'Leonardo da Vinci', sources: ['https://example.org/mona'], abstainReason: null, timedOut: false, ms: 6500 });
    expect(text).toBe('Answer:   Leonardo da Vinci\nSource:   https://example.org/mona\nTime:     6.5 s\n');
  });

  it('prints several sources under one label', () => {
    const text = formatAnswer({ answer: 'A', sources: ['https://a.example', 'https://b.example'], abstainReason: null, timedOut: false, ms: 1234 });
    expect(text).toBe('Answer:   A\nSources:  https://a.example\n          https://b.example\nTime:     1.2 s\n');
  });

  it('says "not sure" and gives the reason in plain words', () => {
    const base = { answer: '', sources: [], timedOut: false, ms: 2500 };
    expect(formatAnswer({ ...base, abstainReason: 'no_evidence' })).toBe(
      'Answer:   not sure\nWhy:      The pages I read do not hold a good answer.\nTime:     2.5 s\n',
    );
    expect(formatAnswer({ ...base, abstainReason: 'contradictory_evidence' })).toContain('The pages disagree');
    expect(formatAnswer({ ...base, abstainReason: 'time_budget' })).toContain('I ran out of time.');
    expect(formatAnswer({ ...base, abstainReason: null })).toContain('I have no answer.');
    expect(formatAnswer({ ...base, abstainReason: 'something_new' })).toContain('I have no answer.');
  });
});

// ---- the whole command, against a fake engine ---------------------------------

// Each of these tests starts a real engine process, so allow more than the default 5 s.
vi.setConfig({ testTimeout: 20_000 });

/** This process's environment without any WEBSCOUT_ or FAKE_ setting, so a developer's own key never reaches a test. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('WEBSCOUT_') && !name.startsWith('FAKE_')) {
      env[name] = value;
    }
  }
  return { ...env, ...extra };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('main, with a fake engine', () => {
  let dir = '';
  let count = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'webscout-ask-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the command. `pidFile` lets a test check afterwards that the engine was stopped. */
  async function run(argv: string[], extra: Record<string, string> = {}, deps: Deps = {}) {
    count += 1;
    const pidFile = join(dir, `pid-${count}.txt`);
    let text = '';
    const code = await main(argv, cleanEnv({ FAKE_PID_FILE: pidFile, ...extra }), {
      bundle: FAKE_ENGINE,
      out: (chunk) => {
        text += chunk;
      },
      ...deps,
    });
    return { code, text, pidFile };
  }

  function expectStopped(pidFile: string): void {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(isAlive(pid)).toBe(false);
  }

  it('answers a question with no model, then stops the engine', async () => {
    const { code, text, pidFile } = await run(['Who painted the Mona Lisa?']);
    expect(code).toBe(0);
    expect(text).toContain('Question: Who painted the Mona Lisa?\n');
    expect(text).toContain('Model:    none (no key is set, so answers are weaker)\n');
    expect(text).toContain('Answer:   question=Who painted the Mona Lisa?|url=|llm=|model=|key=no\n');
    expect(text).toContain('Sources:  https://example.org/one\n          https://example.org/two\n');
    expect(text).toContain('Time:     1.2 s\n');
    expect(text).not.toContain('Tip:');
    expectStopped(pidFile);
  });

  it('asks the sample question when none is typed, and says how to ask another', async () => {
    const { code, text } = await run([]);
    expect(code).toBe(0);
    expect(text).toContain(`question=${SAMPLE_QUESTION}|`);
    expect(text).toContain('Tip: ask your own question with: npm run ask -- "your question"');
  });

  it('passes the start page to the engine', async () => {
    const { text } = await run(['some question', '--url', 'https://example.org/page']);
    expect(text).toContain('|url=https://example.org/page|');
  });

  it('turns the model on when a key is set, after checking the endpoint', async () => {
    const calls: string[] = [];
    const fetchModel = stubFetch((url) => {
      calls.push(url);
      return jsonReply(200, MODEL_LIST);
    });
    const { code, text } = await run(['some question'], { WEBSCOUT_LLM_KEY: 'test-key-123' }, { fetchModel });
    expect(code).toBe(0);
    expect(calls).toEqual([`${TOKEN_LAB_URL}/models`]);
    expect(text).toContain('Model:    MiniCPM5-2B at AMD Token Lab\n');
    expect(text).toContain(`|llm=${TOKEN_LAB_URL}|model=MiniCPM5-2B|key=yes\n`);
    expect(text).not.toContain('test-key-123');
  });

  it('runs without the model when the endpoint check fails, and says so', async () => {
    const fetchModel = stubFetch(() => jsonReply(401, {}));
    const { code, text } = await run(['some question'], { WEBSCOUT_LLM_KEY: 'test-key-123' }, { fetchModel });
    expect(code).toBe(0);
    expect(text).toContain('Model check failed: the key was not accepted (HTTP 401).\n');
    expect(text).toContain('Model:    none (the check failed, so answers are weaker)\n');
    expect(text).toContain('|llm=|model=|');
    expect(text).not.toContain('test-key-123');
  });

  it('does not use a configured model when --no-model is given', async () => {
    let called = 0;
    const fetchModel = stubFetch(() => {
      called += 1;
      return jsonReply(200, MODEL_LIST);
    });
    const env = { WEBSCOUT_LLM_URL: 'https://example.org/v1', WEBSCOUT_LLM_KEY: 'test-key-123' };
    const { code, text } = await run(['some question', '--no-model'], env, { fetchModel });
    expect(code).toBe(0);
    expect(called).toBe(0);
    expect(text).toContain('Model:    none (you asked for no model)\n');
    expect(text).toContain('|llm=|model=|');
  });

  it('uses another endpoint and model name when they are set', async () => {
    const fetchModel = stubFetch(() => jsonReply(200, MODEL_LIST));
    const env = { WEBSCOUT_LLM_URL: 'https://example.org/v1', WEBSCOUT_MODEL: 'my-model' };
    const { text } = await run(['some question'], env, { fetchModel });
    expect(text).toContain('Model:    my-model at example.org\n');
    expect(text).toContain('|llm=https://example.org/v1|model=my-model|key=no\n');
  });

  it('says "not sure" and why, and still succeeds', async () => {
    const { code, text } = await run(['ask me nothing']);
    expect(code).toBe(0);
    expect(text).toContain('Answer:   not sure\nWhy:      The pages I read do not hold a good answer.\nTime:     2.5 s\n');
  });

  it('reports an engine that crashes at start, with its last words', async () => {
    const { code, text, pidFile } = await run(['some question'], { FAKE_MODE: 'crash' });
    expect(code).toBe(1);
    expect(text).toContain('The engine did not start.\nboom: the fake engine crashed on purpose\n');
    expectStopped(pidFile);
  });

  it('gives up on an engine that never answers, and stops it', async () => {
    const { code, text, pidFile } = await run(['some question'], { FAKE_MODE: 'hang' }, { answerWaitMs: 500 });
    expect(code).toBe(1);
    expect(text).toContain('The engine took too long to answer.\n');
    expectStopped(pidFile);
  });

  it('says how to build the engine when its file is missing', async () => {
    const { code, text } = await run(['some question'], {}, { bundle: join(dir, 'missing.mjs') });
    expect(code).toBe(1);
    expect(text).toContain('npm run build:server');
  });

  it('shows the help text without starting an engine', async () => {
    const { code, text } = await run(['--help']);
    expect(code).toBe(0);
    expect(text).toBe(USAGE);
  });

  it('rejects an unknown option with code 2', async () => {
    const { code, text } = await run(['some question', '--bogus']);
    expect(code).toBe(2);
    expect(text).toContain('I do not know the option --bogus.');
    expect(text).toContain(USAGE);
  });
});
