/**
 * Scoring rules used by the AMD AI League matches 2 and 3, as published in their
 * briefs. The Match 4 brief is not public, so this is an ASSUMPTION kept in one
 * place: if Match 4 differs, change it here and re-run the benchmark.
 *
 * Normalisation: uppercase, remove all whitespace, remove the characters - . · _
 */
export function normalizeAnswer(value: string | null | undefined): string {
  return (value ?? '').toUpperCase().replace(/\s+/g, '').replace(/[-.\u00B7_]/g, '');
}

/**
 * The Match 3 brief also says "94", "94 C" and "94°C" all count as the same answer: a
 * unit after a number is ignored. So when an accepted value is a plain number, a reply
 * that starts with that number and then has a non-digit (the unit) passes too.
 * "940" still fails "94", and "20 July" still fails "2".
 */
function numberWithUnit(got: string, want: string): boolean {
  if (!/^[\d,]+$/.test(want) || !got.startsWith(want)) {
    return false;
  }
  const next = got.charAt(want.length);
  return next === '' || !/[\d,]/.test(next);
}

/** An answer passes when it equals any accepted value after normalisation. */
export function isCorrect(answer: string | null | undefined, accepted: readonly string[]): boolean {
  const got = normalizeAnswer(answer);
  return accepted.some((item) => {
    const want = normalizeAnswer(item);
    return want === got || numberWithUnit(got, want);
  });
}

/** An unanswerable question is expected to produce an empty answer. */
export function isUnanswerable(accepted: readonly string[]): boolean {
  return accepted.length > 0 && accepted.every((item) => normalizeAnswer(item) === '');
}
