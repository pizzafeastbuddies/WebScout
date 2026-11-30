/**
 * Re-scores every saved report in eval/results with the current eval/normalize.ts, so
 * runs made before a scoring change stay comparable.
 *
 *   node eval/rescore.ts
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCorrect, isUnanswerable } from './normalize.ts';

interface Row {
  answer: string;
  accepted: string[];
}

const dir = resolve(dirname(fileURLToPath(import.meta.url)), 'results');

for (const name of readdirSync(dir).filter((file) => file.endsWith('.json')).sort()) {
  const report = JSON.parse(readFileSync(resolve(dir, name), 'utf8')) as { rows: Row[]; model?: string | null };
  const answerable = report.rows.filter((row) => !isUnanswerable(row.accepted));
  const unanswerable = report.rows.filter((row) => isUnanswerable(row.accepted));
  const right = answerable.filter((row) => isCorrect(row.answer, row.accepted)).length;
  const blankRight = unanswerable.filter((row) => isCorrect(row.answer, row.accepted)).length;
  const wrong = report.rows.filter((row) => row.answer !== '' && !isCorrect(row.answer, row.accepted)).length;
  console.log(
    `${name.replace(/\.json$/, '').padEnd(46)} right ${right}/${answerable.length}  blank-ok ${blankRight}/${unanswerable.length}  wrong ${wrong}  model ${report.model ?? '-'}`,
  );
}
