import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TOKEN_LAB_URL } from './askLib.ts';
import { PREFERRED_PORT, WEB_USAGE, parseWebArgs, webMain, type WebDeps } from './webLib.ts';

const FAKE_ENGINE = fileURLToPath(new URL('./testdata/fakeEngine.mjs', import.meta.url));

// Each test starts a real engine process, so allow more than the default 5 s.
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

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubFetch(handler: () => Response): typeof fetch {
  return (() => Promise.resolve(handler())) as typeof fetch;
}

const MODEL_LIST = { data: [{ id: 'MiniCPM5-2B' }] };

describe('parseWebArgs', () => {
  it('reads --no-model and --help', () => {
    expect(parseWebArgs([])).toEqual({ noModel: false, help: false, problem: undefined });
    expect(parseWebArgs(['--no-model']).noModel).toBe(true);
    expect(parseWebArgs(['--help']).help).toBe(true);
    expect(parseWebArgs(['-h']).help).toBe(true);
  });

  it('refuses an unknown option and a question, and says why', () => {
    expect(parseWebArgs(['--bogus']).problem).toBe('I do not know the option --bogus.');
    expect(parseWebArgs(['Who', 'painted']).problem).toContain('ask on the page');
  });
});

describe('webMain, with a fake engine', () => {
  let dir = '';
  let pageDir = '';
  let count = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'webscout-web-'));
    pageDir = join(dir, 'dist');
    mkdirSync(pageDir);
    writeFileSync(join(pageDir, 'index.html'), '<!doctype html><title>page</title>');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Starts the launcher and waits until it has printed its address. `finish` ends it like Ctrl+C. */
  async function launch(argv: string[] = [], extra: Record<string, string> = {}, deps: WebDeps = {}) {
    count += 1;
    const pidFile = join(dir, `pid-${count}.txt`);
    const stop = new AbortController();
    let text = '';
    const finished = webMain(argv, cleanEnv({ FAKE_PID_FILE: pidFile, ...extra }), {
      bundle: FAKE_ENGINE,
      pageDir,
      preferredPort: 0,
      out: (chunk) => {
        text += chunk;
      },
      stop: stop.signal,
      ...deps,
    });
    // Wait for the address, or for the launcher to end without ever printing one.
    let ended = false;
    void finished.then(() => {
      ended = true;
    });
    const deadline = Date.now() + 15_000;
    while (!/http:\/\/127\.0\.0\.1:\d+/.test(text) && !ended && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 50));
    }
    const base = /http:\/\/127\.0\.0\.1:\d+/.exec(text)?.[0] ?? '';
    return {
      base,
      text: () => text,
      pidFile,
      finished,
      async finish() {
        stop.abort();
        return finished;
      },
      async env() {
        return (await (await fetch(`${base}/env`)).json()) as Record<string, string>;
      },
    };
  }

  function expectStopped(pidFile: string): void {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(isAlive(pid)).toBe(false);
  }

  it('starts the engine with the page, prints the address, and stops on Ctrl+C', async () => {
    const run = await launch();
    expect(run.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(run.text()).toContain('WebScout is ready. Open this address in your browser:');
    expect(run.text()).toContain('Model:    none (no key is set, so answers are weaker)');

    const env = await run.env();
    expect(env.page).toBe(pageDir);
    expect(env.llm).toBe('');
    expect(env.port).toBe(run.base.split(':').pop());

    expect(await run.finish()).toBe(0);
    expect(run.text()).toContain('Stopping.');
    expectStopped(run.pidFile);
  });

  it('turns the model on when a key is set, after checking the endpoint, and never prints the key', async () => {
    const fetchModel = stubFetch(() => jsonReply(200, MODEL_LIST));
    const run = await launch([], { WEBSCOUT_LLM_KEY: 'test-key-123' }, { fetchModel });
    const env = await run.env();
    expect(env).toMatchObject({ llm: TOKEN_LAB_URL, model: 'MiniCPM5-2B', key: 'yes' });
    expect(run.text()).toContain('Model:    MiniCPM5-2B at AMD Token Lab');
    expect(run.text()).not.toContain('test-key-123');
    expect(await run.finish()).toBe(0);
    expectStopped(run.pidFile);
  });

  it('runs without the model when the check fails, and says so', async () => {
    const fetchModel = stubFetch(() => jsonReply(401, {}));
    const run = await launch([], { WEBSCOUT_LLM_KEY: 'test-key-123' }, { fetchModel });
    expect(run.text()).toContain('Model check failed: the key was not accepted (HTTP 401).');
    expect((await run.env()).llm).toBe('');
    expect(await run.finish()).toBe(0);
  });

  it('does not use a configured model when --no-model is given', async () => {
    let called = 0;
    const fetchModel = stubFetch(() => {
      called += 1;
      return jsonReply(200, MODEL_LIST);
    });
    const run = await launch(['--no-model'], { WEBSCOUT_LLM_URL: 'https://example.org/v1', WEBSCOUT_LLM_KEY: 'k' }, { fetchModel });
    expect(called).toBe(0);
    expect((await run.env()).llm).toBe('');
    expect(await run.finish()).toBe(0);
  });

  it('uses the preferred port when it is free', async () => {
    const probe = createServer();
    await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
    const free = (probe.address() as { port: number }).port;
    await new Promise<void>((done) => probe.close(() => done()));

    const run = await launch([], {}, { preferredPort: free });
    expect(run.base).toBe(`http://127.0.0.1:${free}`);
    expect(await run.finish()).toBe(0);
  });

  it('uses another port when the preferred one is taken, and prints the real address', async () => {
    const taken = createServer();
    await new Promise<void>((done) => taken.listen(0, '127.0.0.1', done));
    const busy = (taken.address() as { port: number }).port;
    try {
      const run = await launch([], {}, { preferredPort: busy });
      expect(run.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(run.base).not.toBe(`http://127.0.0.1:${busy}`);
      expect(await run.finish()).toBe(0);
    } finally {
      await new Promise<void>((done) => taken.close(() => done()));
    }
  });

  it('prefers port 8765', () => {
    expect(PREFERRED_PORT).toBe(8765);
  });

  it('reports an engine that crashes at start, with its last words', async () => {
    const run = await launch([], { FAKE_MODE: 'crash' });
    expect(await run.finished).toBe(1);
    expect(run.text()).toContain('The engine did not start.\nboom: the fake engine crashed on purpose');
    expect(run.text()).not.toContain('WebScout is ready');
    expectStopped(run.pidFile);
  });

  it('returns 1 when the engine stops by itself after it started', async () => {
    const run = await launch();
    await fetch(`${run.base}/die`).then((response) => response.text());
    expect(await run.finished).toBe(1);
    expect(run.text()).toContain('The engine stopped by itself.');
    expectStopped(run.pidFile);
  });

  it('says how to build, when the engine file or the page is missing', async () => {
    const noEngine = await launch([], {}, { bundle: join(dir, 'missing.mjs') });
    expect(await noEngine.finished).toBe(1);
    expect(noEngine.text()).toContain('npm run build:server');

    const noPage = await launch([], {}, { pageDir: join(dir, 'no-page') });
    expect(await noPage.finished).toBe(1);
    expect(noPage.text()).toContain('npm run build');
  });

  it('shows the help text, and refuses a wrong command line with code 2', async () => {
    const help = await launch(['--help']);
    expect(await help.finished).toBe(0);
    expect(help.text()).toBe(WEB_USAGE);

    const wrong = await launch(['--bogus']);
    expect(await wrong.finished).toBe(2);
    expect(wrong.text()).toContain('I do not know the option --bogus.');
  });
});
