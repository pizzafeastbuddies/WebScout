# WebScout

![Made for AMD AI League Match 4](https://img.shields.io/badge/Made%20for-AMD--AI--League--Match--4-ED1C24)

WebScout answers a question from web pages. It shows the evidence and the sources. When the pages do not hold a good answer, it says "not sure" instead of guessing.

It works like retrieval-augmented question answering, with one difference: the language model never writes the answer. It can only pick a value from text the engine already retrieved, and the engine checks that value against the page. Without a model the engine still runs, with weaker results.

## Try it

```bash
git clone https://github.com/pizzafeastbuddies/WebScout.git
cd WebScout
npm install
npm run web
```

Open the address it prints. You need Node.js 22.18 or newer (built and tested on Node 24). With no model key, answers are weaker: see [How well does it work](#how-well-does-it-work). To turn a model on, bring your own key: see [Use your own key](#use-your-own-key).

## How it works

1. **Understand** the question and the kind of answer it wants (a name, a date, a number).
2. **Discover** pages. A start URL is used if you give one. Otherwise WebScout searches Wikimedia, with DuckDuckGo as a spare where the network allows.
3. **Fetch** the pages. Only HTML and plain text are read, pages over 5 MB are cut short, and a time budget ends the run in time.
4. **Extract** possible answers from tables, structured data and text.
5. **Select** the best ones with a small keyword score. A passage must match about half of the question's keywords to count.
6. **Verify** each one. The answer must be found again in the page, have the right shape, and occur in the evidence it cites. Weak answers are rejected.
7. **Pick the value (optional).** A model reads up to 8 verified passages and returns the shortest exact value. The value must occur in the passage it cites and in the full page text. If it does not, it is dropped.
8. **Format** the answer with its evidence, or abstain.

## Where the AI is

| Step | Uses a model? |
|---|---|
| Understand, discover, fetch, extract, select | No. Rules and keyword scores. |
| Verify | No. Text checks against the page. |
| Pick the exact value | Optional. Any OpenAI-compatible chat endpoint. |
| Format | No. |

There is no vector database and there are no embeddings. Passages are found by keyword search and keyword scoring.

What happens when the model step does not give a value:

- **No model set.** The engine returns its best verified answer. It abstains when sources disagree at equal strength.
- **Model set, but no reply in time.** The engine keeps an extracted number, date, version or table cell. It abstains when the best passage is only a sentence.
- **Model names a value that is not in the page.** The engine abstains.

## How well does it work

A small test of my own: 36 questions in `eval/questions.jsonl`. 33 have an answer and 3 do not. Both runs below used the same code (commit `2d1703d`) and live pages on 2026-12-05, one after the other. The model is the only change between them.

| Run | Right (of 33) | Wrong answers given (of 36) | "Not sure" right (of 3) | Median time |
|---|---|---|---|---|
| No model | 6 | 21 | 2 | 3.0 s |
| With a model (MiniCPM5-2B) | 24 | 0 | 3 | 6.6 s |

The model lifts the right answers from 6 to 24. Wrong answers fall from 21 to none in this run (earlier model runs had 1 or 2). All 9 misses with the model are "not sure". The pages were read, but the model found no value in them, so WebScout said so instead of guessing. By category, names and places are all right (11 of 11). Dates, measures and tables are the weak spots (8 of 16).

Earlier runs on 2026-11-29, made while the retrieval code was still changing, gave 24, 26 and 25 right with the same model. Treat 24 as about right, not exact: live pages change, and a run can move by a few questions.

The saved reports are in `eval/results/`, and `eval/README.md` lists every run, including a larger model (Qwen3.8-27B: 20 right, 5 wrong answers, slower). `node eval/rescore.ts` prints the numbers from the files. To run the test yourself, use `npm run eval` and read `eval/README.md` first. This is a sanity check on questions I wrote myself, not a published benchmark.

## Run it

All the commands:

```bash
npm install
npm run web         # the web page with the local engine (start here)
npm run ask         # ask a sample question from the command line
npm run dev         # the web page alone, for working on it, at http://localhost:3000
npm test            # engine tests
npm run typecheck   # type check
npm run test:app    # Python tests for app/app.py
npm run build       # production build of the web page
```

## Use the web page

```bash
npm run web
```

This builds the page and the engine, starts the engine on this computer, and prints an address, usually `http://127.0.0.1:8765`. Open it. The page chooses "The local engine" for you. Press Ctrl+C in the terminal to stop.

The page has three sources:

| Source | What it does | Uses a model? |
|---|---|---|
| Saved page snapshots | Reads a small set of saved pages. Works offline. | No |
| The live web | The browser reads pages itself, so it only reaches sites that allow browsers to read them (CORS). | No |
| The local engine | Sends the question to the engine on this computer. It can read any page. | When a key is set |

The model is set up the same way as for `npm run ask`, described below. The key stays in the engine on your computer. It is never sent to the page. To start without a model, run `npm run web -- --no-model`.

The engine listens on this computer only, and it serves the page itself. It refuses a request from any other website, so only the page it gives out can use it.

`npm run dev` shows the page alone, for working on it. There the first two sources work and the local engine shows "Not available here", because the engine comes with `npm run web`.

Try these in the saved snapshots: "What is the peak throughput in Chile?" (a table cell) and "What is the peak throughput of the Nimbus Relay in Antarctica?" (a correct "not sure").

## Ask from the command line

One command builds the engine, starts it on this computer, asks your question, prints the answer and its sources, and stops the engine:

```bash
npm run ask -- "Who painted the Mona Lisa?"
```

Leave the question out to try a sample. Options go after the question:

| Option | What it does |
|---|---|
| `--url https://example.org/page` | Read only this page. |
| `--no-model` | Do not use a model, even if a key is set. |
| `--help` | Show the help text. |

Example output:

```text
Question: Who painted the Mona Lisa?
Model:    MiniCPM5-2B at AMD Token Lab
Working. This can take up to 25 seconds.

Answer:   Leonardo da Vinci
Source:   https://en.wikipedia.org/wiki/Two%E2%80%93Mona_Lisa_theory
Time:     13.3 s
```

The model turns on when `WEBSCOUT_LLM_KEY` is set. With only a key, WebScout uses [AMD Token Lab](https://notebooks.amd.com/tokenlab) (sign-in needed) and the model `MiniCPM5-2B`. In PowerShell:

```powershell
$env:WEBSCOUT_LLM_KEY = "your-key-here"   # keep keys out of git
npm run ask -- "Who painted the Mona Lisa?"
```

WebScout checks the endpoint first. If the check fails, it says why and runs without the model. With no key at all, the engine still runs, with weaker answers. `npm run ask` and `npm run web` need Node 22.18 or newer.

These settings control the model and its time limits. They work for `npm run web`, for `npm run ask` and for the engine server below. To use a key of your own, see the next section.

| Variable | Meaning | Default |
|---|---|---|
| `WEBSCOUT_LLM_KEY` | API key, if the endpoint needs one. | none |
| `WEBSCOUT_LLM_URL` | Base URL of an OpenAI-compatible endpoint. The engine server needs it to use a model. `npm run web` and `npm run ask` fill in AMD Token Lab when only a key is set. | not set |
| `WEBSCOUT_MODEL` | Model name at that endpoint. | `MiniCPM5-2B` for `npm run web` and `npm run ask` on Token Lab, `openbmb/MiniCPM5-2B` in the engine server |
| `WEBSCOUT_LLM_TIMEOUT_MS` | Time limit for the model call. | `12000` |
| `WEBSCOUT_BUDGET_MS` | Time limit for one whole run. The web page stops waiting after 35 seconds. | `24000` |

### Use your own key

You do not need my key. The model step works with a key and an endpoint of your own.

1. **Get a key.** I used a free key from [AMD Token Lab](https://notebooks.amd.com/tokenlab). WebScout speaks the OpenAI chat format, so other servers such as vLLM, Ollama or a hosted API may work. I only tested Token Lab, so another server may need a fix. WebScout also asks the server for its model list (`GET /models`) before it uses the model, so the server needs that route too.

2. **Set it.** For a Token Lab key, the key alone is enough. For any other server, set the address and the model name too. In PowerShell:

   ```powershell
   $env:WEBSCOUT_LLM_KEY = "your-key-here"
   $env:WEBSCOUT_LLM_URL = "https://your-server.example/v1"   # not needed for a Token Lab key
   $env:WEBSCOUT_MODEL = "your-model-name"                     # not needed for a Token Lab key
   npm run web
   ```

3. **Keep it for next time.** Those lines last only for that terminal. To keep the key, save it once in your user environment, then open a new terminal:

   | System | Command |
   |---|---|
   | Windows | `setx WEBSCOUT_LLM_KEY "your-key-here"` |
   | macOS or Linux | add `export WEBSCOUT_LLM_KEY="your-key-here"` to `~/.zshrc` or `~/.bashrc` |

   WebScout reads the key from the environment only. It does not read a `.env` file, and it never writes the key to a file or sends it to the page. Any program you run can read your environment, so use a key you can revoke, and never put it in a file inside this folder.

**Will a stronger model give stronger results?** Maybe, so measure it. In my test the model lifted the score from 6 to 24 of 33. A bigger model is not automatically better. The larger one I tried, Qwen3.8-27B, scored 20 and gave 5 wrong answers in my first round of runs (MiniCPM5-2B scored 24 then), and it was slower. A slow model can also run out of the time WebScout gives it: 12 seconds for the model call and 24 seconds for the whole run. You can raise `WEBSCOUT_LLM_TIMEOUT_MS` and `WEBSCOUT_BUDGET_MS`, but the web page stops waiting after 35 seconds, so keep the run limit under 30000 (30 seconds).

To measure your own key on the same 36 questions, set all three variables. This test does not use the Token Lab shortcut: with only a key it runs with no model. It makes about 36 model calls and takes about 7 minutes.

```powershell
$env:WEBSCOUT_LLM_URL = "https://your-server.example/v1"
$env:WEBSCOUT_MODEL = "your-model-name"
$env:WEBSCOUT_LLM_KEY = "your-key-here"
$env:EVAL_PACE_MS = "5000"
$env:EVAL_OUT = "my-model"
npm run eval
node eval/rescore.ts
```

The report is saved as `eval/results/my-model.json`, so you can compare it with the others later. `node eval/rescore.ts` prints one line for every saved report.

If the model step fails (a wrong key, a busy server, a slow model), the run does not crash. WebScout keeps a number, date, version or table cell it already found, or says "not sure", and the trace on the page says why.

### Run the engine server yourself

`app/app.py` is the contest entry point. It asks a running engine server and writes a JSON file with `answer` and `source_urls`.

The server has three routes: `GET /healthz` (is it up, and which model), `POST /answer` (the short answer that `app.py` uses) and `POST /retrieve` (the full result that the web page uses). Set `WEBSCOUT_STATIC_DIR` to the `dist` folder and it serves the built web page too. `npm run web` does that for you.

1. Build the server:

   ```bash
   npm run build:server
   ```

2. Start it, pointed at an OpenAI-compatible endpoint. In PowerShell:

   ```powershell
   $env:WEBSCOUT_LLM_URL = "https://api.tokenlab.amd.com/v1"
   $env:WEBSCOUT_MODEL = "MiniCPM5-2B"
   $env:WEBSCOUT_LLM_KEY = "your-key-here"   # keep keys out of git
   node dist-server/engine-server.mjs
   ```

   In bash, set the same three variables with `export NAME=value`.

3. In a second terminal, ask a question:

   ```bash
   python app/app.py --find-id demo --query "Who painted the Mona Lisa?" --output-dir out
   ```

   This prints the answer and writes `out/demo_output.json` with two fields, `answer` and `source_urls`.

## Limits and status

- **"The live web" source is limited by browser rules (CORS).** A browser can only read sites that allow it, so that source reaches a small set of sites. "The local engine" and `npm run ask` run on Node and do not have this limit.
- **The local engine only works on this computer.** It listens on 127.0.0.1 and is meant for you, not for a public website. A hosted version would need its own guard against abuse.
- **Only HTML and plain text.** Pages that need JavaScript to show their content are not read. PDFs are skipped.
- **Search is Wikimedia first.** DuckDuckGo is a spare and may be blocked on some networks. For any other site, give a start URL.
- **My limits.** I built this on a laptop with no AMD or NVIDIA GPU and a connection that cannot carry big downloads, and I used no paid API. So:
  - I tested the model step only through AMD Token Lab, with two models (MiniCPM5-2B and Qwen3.8-27B). I never ran a model on my own computer or on an AMD GPU.
  - The Token Lab key I used is free and limited. [One write-up](https://dev.to/gde/cant-beat-free-gemma-4-31b-on-amd-token-lab-with-a-local-chat-page-and-an-adk-agent-c5b), dated 2026-11-13, lists 10 points, a 30-day access period (extendable once by 15 days) and 20 requests a minute per key. My key may have run out by the time you read this, and the terms may have changed, so check the [Token Lab page](https://notebooks.amd.com/tokenlab).
  - So the model numbers in this README can be repeated only with a key of your own. The saved reports in `eval/results/` stay as the record. See [Use your own key](#use-your-own-key).
- **The web page does not keep results.** Reloading it clears the answer. To keep one, run `python app/app.py` (it saves a JSON file, see above) or `npm run eval` (it saves a report).
- **The AMD AI League Match 4 image was not finished in time.** The ROCm container files (`Dockerfile.competition`, `deploy/build-image.sh`, `app/model_server.py`) are written but have never been built or run.

## Deploy

- **Web page on CPU.** `docker compose up --build` serves the built page with nginx on port 80. Tested on CPU. This image has no engine, so only the first two sources work.
- **AMD GPU (ROCm).** See [deploy/AMD_GPU.md](deploy/AMD_GPU.md). The guide and `docker-compose.gpu.yml` are written. They have never been run on an AMD GPU.

## Project layout

| Folder | What is in it |
|---|---|
| `engine/` | The answer pipeline, in TypeScript. It runs in the browser and in Node. |
| `engine/__tests__/` | Tests and sample pages. |
| `src/` | The React web page. |
| `app/` | The one-command demos (`ask.ts`, `web.ts`), the contest client (`app.py`), the engine server, and the contest container's model server. |
| `eval/` | The 36-question test, its scorer, and saved reports. |
| `deploy/` | nginx config, and the AMD GPU (ROCm) guide and scripts. |

## Built with

React, Vite, Tailwind CSS, parse5, Vitest. `app/app.py` uses only the Python standard library.

## License

MIT. See `LICENSE`.
