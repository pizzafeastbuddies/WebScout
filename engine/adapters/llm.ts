import type { AnswerType } from '../types';

/**
 * Optional language-model step.
 *
 * The model is OFF by default: the extractive pipeline runs alone unless a caller
 * passes an adapter in `EngineDeps.llm`. The web page never does. The engine server
 * (`app/engine-server.ts`) and the benchmark runner (`eval/run.eval.ts`) do, when
 * `WEBSCOUT_LLM_URL` is set. With no model, no API key is needed.
 *
 * The interface is shaped the way it is for one reason: a model's answer is only
 * trustworthy if it is tied to the exact evidence it came from. Every claim must
 * carry the ids of the evidence supporting it. `selectWithModel`
 * (`engine/answer/synthesize.ts`) re-checks the claim's text against that passage
 * and against the full page. A model therefore cannot introduce an ungrounded
 * answer, only a different reading of grounded text.
 */

/** A passage offered to the model, already retrieved and identified. */
export interface SynthesisPassage {
  /** Matches `Evidence.id` in the retrieval response. */
  evidenceId: string;
  text: string;
}

export interface SynthesisRequest {
  question: string;
  answerType: AnswerType;
  passages: SynthesisPassage[];
}

/** One assertion, which must cite the evidence that supports it. */
export interface SynthesisClaim {
  text: string;
  /** Must reference ids from `SynthesisRequest.passages`. Verified downstream. */
  evidenceIds: string[];
}

export interface SynthesisResult {
  claims: SynthesisClaim[];
}

export interface LLMAdapter {
  readonly id: string;
  /** `false` means the pipeline must not depend on synthesis succeeding. */
  readonly enabled: boolean;
  /** Resolves to `null` when the adapter cannot or should not synthesise. */
  synthesize(request: SynthesisRequest): Promise<SynthesisResult | null>;
}

/**
 * A stand-in that always declines. With it, or with no adapter at all, the
 * extractive path is the only code path through the pipeline. The real adapter is
 * `OpenAICompatibleLLMAdapter` in `./openaiCompatible`.
 */
export class NoopLLMAdapter implements LLMAdapter {
  readonly id = 'noop';
  readonly enabled = false;

  async synthesize(_request: SynthesisRequest): Promise<SynthesisResult | null> {
    return null;
  }
}
