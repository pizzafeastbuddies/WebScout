# WebScout benchmark

36 questions in `questions.jsonl`. Each has accepted answers. An empty accepted answer (`""`) means the question cannot be answered, and the right result is an empty answer.

Scoring uses `normalize.ts`: uppercase, remove all whitespace, remove `- . · _`. This is the rule from the Match 2 and 3 briefs. The Match 4 brief is not public, so this is an assumption.

```
npm run eval                                     # live run -> eval/results/latest.json
EVAL_PACE_MS=5000 EVAL_OUT=my-run npm run eval   # spaced out, named report
EVAL_IDS=n01,d01 npm run eval                    # only some questions
```

On Windows PowerShell set variables first: `$env:EVAL_PACE_MS="5000"`.

Wikipedia search answers HTTP 429 after about 9 quick requests. Use `EVAL_PACE_MS=5000` to measure extraction. Live pages change, so compare runs made on the same day.

## Results

Every saved report, oldest first. All numbers use the current `normalize.ts`. `node eval/rescore.ts` prints them from the files in `results/`.

- **Right** counts the 33 answerable questions answered correctly.
- **Wrong answers given** counts answers that were given but wrong, over all 36 questions.
- **"Not sure" right** counts the 3 unanswerable questions that got an empty answer.

| Report | What it is | Model | Right (of 33) | Wrong answers given | "Not sure" right (of 3) | Median time |
|---|---|---|---|---|---|---|
| `baseline-raw-2026-11-27` | First run, no pacing, rate-limited | none | 1 | 13 | 3 | 2.4 s |
| `baseline-paced-2026-11-27` | 5 s pacing | none | 3 | 19 | 3 | 2.6 s |
| `after-cpu-fixes-2026-11-27` | After the CPU fixes (earlier save) | none | 6 | 18 | 2 | 2.5 s |
| `after-cpu-fixes3-2026-11-27` | After the CPU fixes (last save) | none | 6 | 19 | 2 | 2.1 s |
| `tokenlab-qwen3.8-27b-2026-11-29` | A larger model | Qwen3.8-27B | 20 | 5 | 3 | 13.9 s |
| `no-model-control-2026-11-29` | No model, run just before the first MiniCPM5-2B run | none | 6 | 21 | 2 | 2.2 s |
| `tokenlab-minicpm5-2b-2026-11-29` | First MiniCPM5-2B run | MiniCPM5-2B | 24 | 2 | 3 | 5.8 s |
| `tokenlab-minicpm5-2b-retrieval-v2-2026-11-29` | After retrieval fixes | MiniCPM5-2B | 26 | 2 | 3 | 5.1 s |
| `tokenlab-minicpm5-2b-retrieval-v3-2026-11-29` | After more retrieval fixes | MiniCPM5-2B | 25 | 1 | 3 | 5.7 s |
| `no-model-final-2026-12-05` | Final code, no model | none | 6 | 21 | 2 | 3.0 s |
| `tokenlab-minicpm5-2b-final-2026-12-05` | Final code, with a model | MiniCPM5-2B | 24 | 0 | 3 | 6.6 s |

The last two rows ran on 2026-12-05 with the code at commit `2d1703d`, one after the other, with `EVAL_PACE_MS=5000`. The only setting that changed was the model.

### What the table shows

- With no model, the engine often returns a wrong sentence or number: 21 wrong answers out of 36.
- With MiniCPM5-2B, wrong answers fall to between 0 and 2. The final run gave none. All 9 of its misses are "not sure": the pages were read and checked, but the model found no value in the passages. They are 3 dates, 3 measures, 2 table cells and 1 long page.
- In the two earliest model runs (2026-11-29), MiniCPM5-2B scored 24 and the larger Qwen3.8-27B scored 20. MiniCPM5-2B was also faster: a median of 5.8 s per question against 13.9 s.
- Across the four MiniCPM5-2B runs the score moved between 24 and 26. Part of that is retrieval fixes made between the runs. Part is live pages and search results changing: at least five questions flipped between pass and miss, in both directions. Do not read a difference of 2 questions as a real change.

### By category, final runs (2026-12-05)

Counts are questions passed. In `unanswerable`, passing means an empty answer.

| Category | Questions | No model | With model |
|---|---|---|---|
| `name` | 6 | 0 | 6 |
| `date` | 6 | 2 | 3 |
| `place` | 5 | 0 | 5 |
| `measure` | 6 | 2 | 3 |
| `table` | 4 | 0 | 2 |
| `long_page` | 4 | 1 | 3 |
| `wrong_page_trap` | 2 | 1 | 2 |
| `unanswerable` | 3 | 2 | 3 |

### Scoring note

Two older reports score one point higher than the numbers stored inside them. On 2026-11-30 (commit `cbbeb6e`) the scoring rule gained a step: a unit after a plain number is ignored, so "94 C" matches "94". That moves `baseline-paced-2026-11-27` from 2 to 3 right, and `retrieval-v3` from 24 to 25 right. Scoring every report with the older rule gives back all the stored numbers.

### Notes on the early runs

The CPU fixes: search retry on HTTP 429, keyword search query, large pages truncated instead of refused, 400 candidates per page, citation-mark removal, year-only answers. Confidence does not separate right from wrong answers (correct: 0.66 to 0.94, wrong: 0.58 to 0.78), so a confidence cutoff does not help. A tried change that treated prose differences as no conflict scored worse (5/33) and broke an existing test, so it was reverted.
