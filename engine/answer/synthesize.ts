import type { LLMAdapter } from '../adapters/llm';
import type { Understanding } from '../query/understand';
import type { AnswerType } from '../types';
import { withinTime } from '../util/time';
import { isValueOfType } from './answerType';
import { shapeAnswer } from './shape';
import { groundAnswer, type GroundingResult, type VerifiedCandidate } from './verify';

/**
 * Optional model step: lets a language model pick the exact VALUE out of passages
 * the extractive pipeline already verified.
 *
 * The model cannot add facts. A claim is accepted only if
 *   1. it cites a passage we sent,
 *   2. its text occurs in that passage (exactly or after case/space folding), and
 *   3. its text occurs in the full text of the page that passage came from.
 * Anything else is dropped. If no claim survives, the caller abstains.
 */

/** How many verified passages are shown to the model. Small on purpose: latency and focus. */
export const MAX_MODEL_PASSAGES = 8;

export type ModelOutcome =
  | { kind: 'skipped' } // no model configured: the extractive path runs alone
  | { kind: 'failed'; reason: string } // a model is configured but gave no usable reply in time
  | { kind: 'declined'; reason: string } // it responded but nothing grounded survived: abstain
  | { kind: 'answered'; best: VerifiedCandidate; ranked: VerifiedCandidate[]; evidenceId: string };

/** What the model step may read about each source page. */
export interface PageLookup {
  /** The page's full grounding text. */
  text: (sourceUrl: string) => string;
  /** The page's title, shown to the model so it can tell "Great Fire of London" from "Second Great Fire of London". */
  title?: (sourceUrl: string) => string | undefined;
}

function passageText(item: VerifiedCandidate, title: string | undefined): string {
  const { candidate } = item;
  const body = candidate.context ? `${candidate.context} | ${candidate.text}` : candidate.text;
  return title ? `[${title}] ${body}` : body;
}

const NUMBER_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven',
  'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
];

/**
 * `groundAnswer`, plus one controlled equivalence: for a number question, the digits
 * "2" count as present when the evidence spells the count as "two". Models often
 * normalise counts to digits, and the value is the same.
 */
function groundedValue(answer: string, evidence: string, answerType: AnswerType): GroundingResult {
  const direct = groundAnswer(answer, evidence);
  if (direct.ok || answerType !== 'number' || !/^\d{1,2}$/.test(answer.trim())) {
    return direct;
  }
  const word = NUMBER_WORDS[Number(answer.trim())];
  if (word && new RegExp(`\\b${word}\\b`, 'i').test(evidence)) {
    return { ok: true, matchType: 'normalised' };
  }
  return direct;
}

export async function selectWithModel(
  llm: LLMAdapter | undefined,
  understanding: Understanding,
  verified: readonly VerifiedCandidate[],
  page: PageLookup,
  /** Time left for the model call. Infinity (the default) means no limit beyond the adapter's own. */
  timeoutMs = Number.POSITIVE_INFINITY,
): Promise<ModelOutcome> {
  if (!llm || !llm.enabled || verified.length === 0) {
    return { kind: 'skipped' };
  }
  if (timeoutMs <= 0) {
    return { kind: 'failed', reason: 'no time was left for the model' };
  }

  const titleOf = (item: VerifiedCandidate) => page.title?.(item.candidate.sourceUrl);
  const shown: VerifiedCandidate[] = [];
  const seen = new Set<string>();
  for (const item of verified) {
    const key = `${item.candidate.sourceUrl}\n${passageText(item, titleOf(item))}`;
    if (!seen.has(key)) {
      seen.add(key);
      shown.push(item);
    }
    if (shown.length >= MAX_MODEL_PASSAGES) {
      break;
    }
  }

  let result;
  try {
    const request = llm.synthesize({
      question: understanding.question,
      answerType: understanding.answerType,
      passages: shown.map((item, index) => ({ evidenceId: `ev-${index + 1}`, text: passageText(item, titleOf(item)) })),
    });
    result = await withinTime(request, timeoutMs);
  } catch {
    return { kind: 'failed', reason: 'the model call failed' };
  }
  if (result === null) {
    return { kind: 'failed', reason: 'the model gave no usable reply in time' };
  }

  const refused: string[] = [];
  for (const claim of result.claims) {
    for (const id of claim.evidenceIds) {
      const index = Number(id.replace(/^ev-/, '')) - 1;
      const source = shown[index];
      if (!source) {
        continue;
      }
      const answer = shapeAnswer(understanding.question, understanding.answerType, claim.text);
      if (!answer || !isValueOfType(answer, understanding.answerType)) {
        refused.push(claim.text);
        continue;
      }
      const inPassage = groundedValue(answer, passageText(source, titleOf(source)), understanding.answerType);
      const inPage = groundedValue(answer, page.text(source.candidate.sourceUrl), understanding.answerType);
      if (!inPassage.ok || !inPage.ok) {
        refused.push(claim.text);
        continue;
      }
      const best: VerifiedCandidate = {
        ...source,
        answer,
        matchType: inPassage.matchType === 'exact' && inPage.matchType === 'exact' ? 'exact' : 'normalised',
      };
      return { kind: 'answered', best, ranked: [best, ...verified.filter((item) => item !== source)], evidenceId: id };
    }
  }

  // Name what was refused, so a failed run explains itself in the trace.
  const shownValues = [...new Set(refused)].slice(0, 2).map((value) => `"${value.slice(0, 60)}"`);
  return {
    kind: 'declined',
    reason:
      shownValues.length > 0
        ? `the model's value ${shownValues.join(', ')} is not in the retrieved evidence, or has the wrong shape`
        : 'the model found no value in the passages',
  };
}
