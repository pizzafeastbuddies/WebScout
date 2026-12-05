import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_BUNDLE, ROOT, engineSettings, freePort, prepareModel, startEngine, stopEngine, waitUntilReady, type Deps } from './askLib.ts';

/**
 * Logic for `npm run web`: start the engine with the built web page, print the address,
 * and keep running until Ctrl+C.
 *
 * `web.ts` is the launcher. This file is separate so a test can import it. It shares the
 * model choice and the engine start-up with `npm run ask` (see `askLib.ts`), and uses
 * only Node's own modules.
 */

export const DEFAULT_PAGE_DIR = resolve(ROOT, 'dist');
/** The address people see is stable when this port is free. Otherwise a free one is used. */
export const PREFERRED_PORT = 8765;
const START_WAIT_MS = 10_000;

export const WEB_USAGE = `Run the WebScout web page with the local engine.

  npm run web

Options:
  --no-model   do not use a language model, even if a key is set
  --help       show this text

It builds the page and the engine, starts the engine, and prints an address.
Open that address in a browser. "The local engine" is chosen for you.
Press Ctrl+C to stop.

To turn the model on, set WEBSCOUT_LLM_KEY. With only a key, AMD Token Lab is used.
To use another endpoint, also set WEBSCOUT_LLM_URL and WEBSCOUT_MODEL.
`;

export interface WebOptions {
  noModel: boolean;
  help: boolean;
  /** A plain-words message when the command line cannot be used. */
  problem?: string;
}

export function parseWebArgs(argv: readonly string[]): WebOptions {
  let noModel = false;
  let help = false;
  let problem: string | undefined;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-model') {
      noModel = true;
    } else if (arg.startsWith('--')) {
      problem ??= `I do not know the option ${arg}.`;
    } else {
      problem ??= `I do not know what to do with "${arg}". This command takes no question: ask on the page.`;
    }
  }
  return { noModel, help, problem };
}

export interface WebDeps extends Pick<Deps, 'out' | 'bundle' | 'fetchModel' | 'startWaitMs' | 'modelCheckMs'> {
  /** The built web page. Defaults to `dist/`. */
  pageDir?: string;
  /** Ends the run the way Ctrl+C does. For tests. */
  stop?: AbortSignal;
  /** The port to try first. Defaults to 8765. */
  preferredPort?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/**
 * Returns the exit code: 0 after Ctrl+C, 1 when the engine could not start or stopped by
 * itself, 2 when the command line is wrong.
 */
export async function webMain(argv: readonly string[], env: NodeJS.ProcessEnv, deps: WebDeps = {}): Promise<number> {
  const out = deps.out ?? ((text: string) => void process.stdout.write(text));
  const options = parseWebArgs(argv);

  if (options.help) {
    out(WEB_USAGE);
    return 0;
  }
  if (options.problem) {
    out(`${options.problem}\n\n${WEB_USAGE}`);
    return 2;
  }

  const bundle = deps.bundle ?? env.WEBSCOUT_BUNDLE ?? DEFAULT_BUNDLE;
  const pageDir = deps.pageDir ?? DEFAULT_PAGE_DIR;
  if (!existsSync(bundle)) {
    out(`I cannot find the engine file: ${bundle}\nBuild it first with: npm run build:server\n`);
    return 1;
  }
  if (!existsSync(resolve(pageDir, 'index.html'))) {
    out(`I cannot find the built page in: ${pageDir}\nBuild it first with: npm run build\n`);
    return 1;
  }

  const model = await prepareModel(env, options.noModel, deps, out);
  const port = await freePort(deps.preferredPort ?? PREFERRED_PORT);
  const engine = startEngine(bundle, engineSettings(env, model, port, { WEBSCOUT_STATIC_DIR: pageDir }));

  // Ctrl+C is how this command is meant to end.
  let interrupt: () => void = () => undefined;
  const interrupted = new Promise<'interrupted'>((done) => {
    interrupt = () => done('interrupted');
  });
  const onExit = () => engine.child.kill();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  process.once('exit', onExit);
  if (deps.stop?.aborted) {
    interrupt();
  }
  deps.stop?.addEventListener('abort', interrupt, { once: true });

  try {
    const base = `http://127.0.0.1:${port}`;
    if (!(await waitUntilReady(base, engine, deps.startWaitMs ?? START_WAIT_MS))) {
      // A crashed engine may still be handing over its last words.
      await Promise.race([engine.closed, sleep(500)]);
      const why = engine.stderr();
      out(`The engine did not start.${why ? `\n${why}` : ''}\n`);
      return 1;
    }

    out(`\nWebScout is ready. Open this address in your browser:\n\n  ${base}\n\n`);
    out('"The local engine" is chosen for you. Press Ctrl+C here to stop.\n');

    const first = await Promise.race([interrupted, engine.closed.then(() => 'ended' as const)]);
    if (first === 'ended') {
      // Ctrl+C reaches the engine too, and it may end a moment before this program hears it.
      const late = await Promise.race([interrupted, sleep(300).then(() => 'none' as const)]);
      if (late === 'none') {
        const why = engine.stderr();
        out(`\nThe engine stopped by itself.${why ? `\n${why}` : ''}\n`);
        return 1;
      }
    }
    out('\nStopping.\n');
    return 0;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    process.off('exit', onExit);
    deps.stop?.removeEventListener('abort', interrupt);
    await stopEngine(engine);
  }
}
