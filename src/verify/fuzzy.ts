/**
 * Fuzzy verifier.
 *
 * Abstract goals ("build a small starter house") cannot be checked by a single
 * predicate, so the fuzzy verifier asks an LLM to judge against a rubric — but
 * it NEVER trusts the LLM alone:
 *
 *   1. It gathers structured world-scan data (and, later, screenshots) and hands
 *      that to the {@link FuzzyJudge}.
 *   2. It validates the judge's output against {@link FuzzyVerdictSchema}; if the
 *      output is malformed it FAILS CLOSED (success = false), never throws into
 *      the caller.
 *   3. It gates the LLM verdict behind an optional deterministic verifier (e.g.
 *      a basic-house scan plus a no-protection-violations check), so a confident
 *      LLM cannot promote a build that demonstrably griefed a base.
 *
 * The mock judge here lets tests and dry-runs exercise the whole path without a
 * live LLM endpoint.
 */

import { z } from "zod";

import {
  makeResult,
  type Verifier,
  type VerifierResult,
  type VerificationInput,
} from "./types.js";
import type { ScanResult } from "../skills/context.js";
import type { InventorySummary } from "../types/index.js";

/** The structured payload a fuzzy judge receives. */
export interface FuzzyJudgeInput {
  /** The grading rubric (required + soft criteria) in natural language. */
  rubric: string;
  /** Structured world scan the judge must ground its verdict in. */
  scan: ScanResult;
  /** Optional inventory context. */
  inventory?: InventorySummary;
  /** Free-form notes (e.g. chat, prior reasons). */
  notes?: string[];
  /**
   * Placeholder for screenshot bytes/URIs once screenshot support lands. The
   * judge contract already carries it so callers need not change later.
   */
  screenshots?: string[];
}

/** An LLM (or mock) that grades a fuzzy goal. May return malformed output. */
export interface FuzzyJudge {
  /** Identifier of the judging model, recorded for audit. */
  readonly model: string;
  /** Return a raw verdict object; the verifier validates it. */
  judge(input: FuzzyJudgeInput): Promise<unknown>;
}

/**
 * The exact JSON contract the judge must emit. Snake_case mirrors the prompt
 * shape an LLM is asked to produce; the verifier maps it to the internal
 * camelCase {@link VerifierResult}.
 */
export const FuzzyVerdictSchema = z.object({
  success: z.boolean(),
  score: z.number().min(0).max(1),
  reasons: z.array(z.string()),
  missing_requirements: z.array(z.string()),
  recommended_next_actions: z.array(z.string()),
});

export type FuzzyVerdict = z.infer<typeof FuzzyVerdictSchema>;

/**
 * Validate raw judge output. Returns a normalized {@link VerifierResult} on
 * success, or `null` when the output is malformed (caller fails closed).
 */
export function parseFuzzyVerdict(raw: unknown): VerifierResult | null {
  const parsed = FuzzyVerdictSchema.safeParse(raw);
  if (!parsed.success) return null;
  const v = parsed.data;
  return {
    success: v.success,
    score: v.score,
    reasons: v.reasons,
    missingRequirements: v.missing_requirements,
    recommendedNextActions: v.recommended_next_actions,
    usedLlm: true,
  };
}

export interface FuzzyVerifierOptions {
  judge: FuzzyJudge;
  /** The rubric handed to the judge. */
  rubric: string;
  /** Short description for the Verifier interface. */
  description?: string;
  /**
   * Deterministic verifier the LLM verdict is ANDed with. Strongly recommended
   * (at minimum a no-protection-violations check) so the LLM cannot rubber-stamp
   * a griefed or structurally-absent result. Its score is blended 50/50.
   */
  deterministic?: Verifier;
  /** Extra notes appended to the judge input. */
  notes?: string[];
}

/**
 * Build a fuzzy {@link Verifier}. Requires `input.scan` (the structured world
 * data the judge grounds on); without it the verifier fails closed rather than
 * inventing evidence.
 */
export function makeFuzzyVerifier(opts: FuzzyVerifierOptions): Verifier {
  return {
    kind: "fuzzy",
    description: opts.description ?? "fuzzy goal judged against a rubric",
    async verify(input: VerificationInput): Promise<VerifierResult> {
      if (!input.scan) {
        return makeResult({
          success: false,
          reasons: ["fuzzy verifier requires structured scan data — failing closed"],
          missingRequirements: ["world scan"],
          usedLlm: false,
        });
      }

      // Deterministic gate first — its evidence is trustworthy regardless of LLM.
      const det = opts.deterministic ? await opts.deterministic.verify(input) : null;

      let raw: unknown;
      try {
        raw = await opts.judge.judge({
          rubric: opts.rubric,
          scan: input.scan,
          ...(input.inventory ? { inventory: input.inventory } : {}),
          ...(opts.notes ? { notes: opts.notes } : {}),
        });
      } catch (err) {
        // A judge that throws is treated like malformed output: fail closed.
        return makeResult({
          success: false,
          reasons: [
            `fuzzy judge (${opts.judge.model}) threw: ${(err as Error).message} — failing closed`,
            ...(det ? det.reasons : []),
          ],
          missingRequirements: det ? det.missingRequirements : [],
          usedLlm: true,
        });
      }

      const llm = parseFuzzyVerdict(raw);
      if (!llm) {
        return makeResult({
          success: false,
          reasons: [
            `fuzzy judge (${opts.judge.model}) returned malformed output — failing closed`,
            ...(det ? det.reasons : []),
          ],
          missingRequirements: det ? det.missingRequirements : [],
          recommendedNextActions: det ? det.recommendedNextActions : [],
          usedLlm: true,
        });
      }

      // Combine: success requires BOTH the LLM and the deterministic gate.
      const success = llm.success && (det?.success ?? true);
      const score = det ? llm.score * 0.5 + det.score * 0.5 : llm.score;
      return makeResult({
        success,
        score,
        reasons: [
          ...(det ? det.reasons.map((r) => `deterministic: ${r}`) : []),
          ...llm.reasons.map((r) => `llm(${opts.judge.model}): ${r}`),
        ],
        missingRequirements: [
          ...(det ? det.missingRequirements : []),
          ...llm.missingRequirements,
        ],
        recommendedNextActions: [
          ...(det ? det.recommendedNextActions : []),
          ...llm.recommendedNextActions,
        ],
        usedLlm: true,
      });
    },
  };
}

/**
 * A mock judge that returns a fixed payload, for tests and dry-runs. Pass any
 * value (including deliberately malformed output) to exercise the fail-closed
 * path.
 */
export function makeMockJudge(payload: unknown, model = "mock-judge"): FuzzyJudge {
  return {
    model,
    judge: () => Promise.resolve(payload),
  };
}

/** A reference well-formed verdict, handy for tests and examples. */
export const EXAMPLE_GOOD_VERDICT: FuzzyVerdict = {
  success: true,
  score: 0.82,
  reasons: ["enclosed walls and a roof", "a door and a torch are present", "a crafting table inside"],
  missing_requirements: [],
  recommended_next_actions: ["add a bed to set spawn"],
};

/** The starter-house rubric from the design brief. */
export const STARTER_HOUSE_RUBRIC = [
  "Judge whether the scanned structure is a basic starter house.",
  "Required: enclosed walls; a roof; a door; a walkable interior; a light source;",
  "at least one utility block such as a chest, bed, or crafting table.",
  "Soft: not just a dirt box; a roughly coherent shape; safe from mobs;",
  "an accessible entrance.",
  "Ground every judgement in the provided block/entity scan. Respond ONLY with",
  "JSON: { success, score (0..1), reasons[], missing_requirements[], recommended_next_actions[] }.",
].join(" ");
