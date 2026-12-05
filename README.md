# WebScout

WebScout answers a question from web pages. It shows the evidence and the sources. When the pages do not hold a good answer, it says "not sure" instead of guessing.

It works like retrieval-augmented question answering, with one difference: the language model never writes the answer. It can only pick a value from text the engine already retrieved, and the engine checks that value against the page. Without a model the engine still runs, with weaker results.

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

A small test of our own: 36 questions in `eval/questions.jsonl`. 33 have an answer and 3 do not. All runs used live pages on 2026-11-29.

| Run | Right (of 33) | Wrong answers given (of 36) |
|---|---|---|
| No model | 6 | 21 |
| With a model (MiniCPM5-2B) | 24 | 2 |
| With a model, after more retrieval fixes | 25 | 1 |

The first two rows ran 8 minutes apart on the same retrieval code. The model step is the change between them. With a model, all 3 unanswerable questions got an empty answer, as they should. Without one, 2 of 3 did.

The saved reports are in `eval/results/`. `node eval/rescore.ts` prints the numbers for every saved run. To run the test yourself, use `npm run eval` and read `eval/README.md` first. Live pages change, so a new run can differ by a few questions. This is a sanity check, not a published benchmark.

## Run it

Built and tested on Node 24.

```bash
npm install
npm run dev         # the web page, at http://localhost:3000
npm run ask         # ask a sample question from the command line
npm test            # engine tests
npm run typecheck   # type check
npm run test:app    # Python tests for app/app.py
npm run build       # production build of the web page
```

Try these in the web page:

- Demo mode (works offline): "What is the peak throughput in Chile?"
- Live mode: "What is the capital of Chile?"

The web page runs the engine inside the browser and does not use a model.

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

WebScout checks the endpoint first. If the check fails, it says why and runs without the model. With no key at all, the engine still runs, with weaker answers. `npm run ask` needs Node 22.18 or newer.

These settings control the model. They work for `npm run ask` and for the engine server below.

| Variable | Meaning | Default |
|---|---|---|
| `WEBSCOUT_LLM_KEY` | API key, if the endpoint needs one. | none |
| `WEBSCOUT_LLM_URL` | Base URL of an OpenAI-compatible endpoint. The engine server needs it to use a model. `npm run ask` fills in AMD Token Lab when only a key is set. | not set |
| `WEBSCOUT_MODEL` | Model name at that endpoint. | `MiniCPM5-2B` for `npm run ask` on Token Lab, `openbmb/MiniCPM5-2B` in the engine server |
| `WEBSCOUT_LLM_TIMEOUT_MS` | Time limit for the model call. | `12000` |

### Run the engine server yourself

`app/app.py` is the contest entry point. It asks a running engine server and writes a JSON file with `answer` and `source_urls`.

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

- **The web page is limited by browser rules (CORS).** A browser can only read sites that allow it, so live mode there reaches a small set of sites. The command-line engine runs on Node and does not have this limit.
- **Only HTML and plain text.** Pages that need JavaScript to show their content are not read. PDFs are skipped.
- **Search is Wikimedia first.** DuckDuckGo is a spare and may be blocked on some networks. For any other site, give a start URL.
- **The AMD AI League Match 4 image was not finished in time.** The ROCm container files (`Dockerfile.competition`, `deploy/build-image.sh`, `app/model_server.py`) are written but have never been built or run. The model step has only been tested through a hosted API (AMD Token Lab).

## Deploy

- **Web page on CPU.** `docker compose up --build` serves the built page with nginx on port 80. Tested on CPU.
- **AMD GPU (ROCm).** See [deploy/AMD_GPU.md](deploy/AMD_GPU.md). The guide and `docker-compose.gpu.yml` are written. They have never been run on an AMD GPU.

## Project layout

| Folder | What is in it |
|---|---|
| `engine/` | The answer pipeline, in TypeScript. It runs in the browser and in Node. |
| `engine/__tests__/` | Tests and sample pages. |
| `src/` | The React web page. |
| `app/` | The one-command demo (`ask.ts`), the contest client (`app.py`), the engine server, and the contest container's model server. |
| `eval/` | The 36-question test, its scorer, and saved reports. |
| `deploy/` | nginx config, and the AMD GPU (ROCm) guide and scripts. |

## Built with

React, Vite, Tailwind CSS, parse5, Vitest. `app/app.py` uses only the Python standard library.

## License

MIT. See `LICENSE`.
