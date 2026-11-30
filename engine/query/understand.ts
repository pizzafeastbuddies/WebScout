import type { AnswerType } from '../types';
import { contentTokens, normalizeForMatch } from '../util/text';

/**
 * What the engine decided the question is asking for.
 *
 * Deliberately small: an answer type and a bag of keywords. No model, no
 * paraphrase, no query rewriting. The challenge rewards accurate retrieval, and a
 * deterministic reading of the question is far easier to reason about when an
 * answer turns out to be wrong than a probabilistic one would be.
 */
export interface Understanding {
  /** The question exactly as supplied, trimmed by the contract layer. */
  question: string;
  /** Shapes which candidates can become answers, and is reported in the result. */
  answerType: AnswerType;
  /** Question terms that carry meaning. Empty means the question is unanswerable as posed. */
  keywords: string[];
  /** The named thing the question is about ("Eiffel Tower"), when it names one. Used for search. */
  subject?: string;
}

const NUMBER_CUES = /\b(how (?:many|much|often)|number of|count(?:ed|s)?|total|sum of|percentage|percentage of|percent of)\b/;
const VERSION_CUES = /\b(version|versions|release number|build number|revision)\b/;
const DATE_CUES = /\b(when|what (?:year|date|day|month)|since when|as of|released|published|founded|established|inception|launched|introduced|discontinued)\b/;
const COMPARISON_CUES = /\b(difference|compared?|versus|vs\.?|higher|lower|faster|slower|larger|smaller|taller|heavier|more than|less than|older|newer)\b/;
const LIST_CUES = /\b(list|list all|which (?:of )?(?:the )?\w+s|name (?:the|all|any|some)|examples? of|what are the)\b/;

/**
 * Classifies the expected answer type, most specific cue first.
 *
 * "When was version 2.1 released?" contains both a version cue and a date cue;
 * version is checked first because that is the value the question is actually
 * after. Ordering here is the whole of the classification policy.
 */
export function classifyAnswerType(question: string): AnswerType {
  const normalised = normalizeForMatch(question);
  if (VERSION_CUES.test(normalised)) return 'version';
  if (NUMBER_CUES.test(normalised)) return 'number';
  if (DATE_CUES.test(normalised)) return 'date';
  if (COMPARISON_CUES.test(normalised)) return 'comparison';
  if (LIST_CUES.test(normalised)) return 'list';
  return 'fact';
}

/** Words that open a question: capitalised only because they start the sentence. */
const OPENERS: ReadonlySet<string> = new Set([
  'what', 'who', 'whom', 'whose', 'which', 'when', 'where', 'why', 'how', 'in', 'on', 'at', 'is', 'are',
  'was', 'were', 'did', 'does', 'do', 'can', 'could', 'name', 'list', 'give', 'tell', 'find', 'show',
  'for', 'from', 'of', 'to', 'during', 'the', 'a', 'an',
]);

/** Lower-case words allowed inside a name: "Great Fire of London", "Leonardo da Vinci". */
const NAME_JOINERS: ReadonlySet<string> = new Set([
  'of', 'the', 'de', 'da', 'del', 'di', 'du', 'van', 'von', 'der', 'den', 'la', 'le', 'and', '&',
]);

function isNameToken(token: string): boolean {
  return /^[A-Z0-9]/.test(token);
}

/**
 * The named thing a question is about: "Eiffel Tower", "Great Fire of London",
 * "Apollo 11". It is the longest run of capitalised words (joined by "of", "da" ...),
 * ignoring the capitalised word that merely opens the sentence. Undefined when the
 * question names nothing ("How many bones are in the adult human body?").
 *
 * Search uses it to find the subject's own page, which is where its facts live.
 */
export function subjectPhrase(question: string): string | undefined {
  const tokens = question
    .replace(/[?!,;:"“”()[\]]/g, ' ')
    .replace(/\.(?=\s|$)/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.replace(/['’]s$/, ''));

  const runs: string[][] = [];
  let run: string[] = [];
  const close = () => {
    if (run.some((token) => /^[A-Z]/.test(token))) {
      runs.push(run);
    }
    run = [];
  };

  tokens.forEach((token, index) => {
    if (index === 0 && OPENERS.has(token.toLowerCase())) {
      close();
      return;
    }
    if (isNameToken(token)) {
      run.push(token);
      return;
    }
    const next = tokens[index + 1];
    if (run.length > 0 && NAME_JOINERS.has(token.toLowerCase()) && next !== undefined && isNameToken(next)) {
      run.push(token);
      return;
    }
    close();
  });
  close();

  if (runs.length === 0) {
    return undefined;
  }
  return runs.reduce((best, current) => (current.length > best.length ? current : best)).join(' ');
}

export function understand(question: string): Understanding {
  const normalised = normalizeForMatch(question);
  return {
    question,
    answerType: classifyAnswerType(normalised),
    keywords: [...new Set(contentTokens(normalised))],
    subject: subjectPhrase(question),
  };
}
