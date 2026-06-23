/**
 * Verifier vocabulary (Run 4).
 *
 * A verifier decides whether a skill or goal *actually* succeeded — it is the
 * "self" in self-verification. Verifiers come in two flavors:
 *
 *  - {@link Verifier} of kind `"deterministic"`: a machine-checkable predicate
 *    over structured world/inventory/protection evidence (e.g. "inventory has
 *    >= 16 oak_log", "a block is placed at (x,y,z)", "no protection violation
 *    occurred"). Confidence is total (score is 0 or 1).
 *  - {@link Verifier} of kind `"fuzzy"`: combines deterministic world scans with
 *    an LLM rubric for abstract goals ("a starter house"). It NEVER relies on
 *    the LLM alone, and it fails closed if the LLM output is malformed.
 *
 * Every verifier returns the same {@link VerifierResult} shape so the planner,
 * the repair loop, and the promotion system can branch on it uniformly. This is
 * intentionally distinct from the coarse `VerificationResult` in
 * `src/types/index.ts`; a later phase can map one onto the other.
 */

import type {
  Bounds,
  Dimension,
  InventorySummary,
  Position,
} from "../types/index.js";
import type {
  ProtectionEvent,
  WorldView,
} from "../safety/protectionService.js";
import type { ScanResult } from "../skills/context.js";

/** The uniform result every verifier produces. */
export interface VerifierResult {
  /** Did the goal/skill succeed? Hard requirements all met. */
  success: boolean;
  /** Confidence/quality in [0,1]. Deterministic checks are 0 or 1. */
  score: number;
  /** Human-readable justifications for the verdict. */
  reasons: string[];
  /** Hard requirements that were not satisfied (empty on success). */
  missingRequirements: string[];
  /** Concrete next steps the agent could take to satisfy the goal. */
  recommendedNextActions: string[];
  /** True when an LLM contributed to the verdict (fuzzy verifiers). */
  usedLlm: boolean;
}

/**
 * The structured evidence handed to a verifier. A verifier uses whatever subset
 * it needs; missing evidence it requires causes it to fail closed.
 */
export interface VerificationInput {
  /** Post-action inventory snapshot. */
  inventory?: InventorySummary;
  /** Read-only world access for geometric checks. */
  world?: WorldView;
  /** Where the bot ended up. */
  position?: Position;
  dimension?: Dimension;
  /** A pre-computed area scan (block/entity counts within bounds). */
  scan?: ScanResult;
  /** Protection decisions recorded during the attempt. */
  protectionEvents?: readonly ProtectionEvent[];
}

export type VerifierKind = "deterministic" | "fuzzy";

/** A uniform, composable verifier. */
export interface Verifier {
  readonly kind: VerifierKind;
  /** One-line description of what this verifier checks. */
  readonly description: string;
  verify(input: VerificationInput): Promise<VerifierResult>;
}

/** Build a {@link VerifierResult}, filling sensible defaults. */
export function makeResult(partial: Partial<VerifierResult> & { success: boolean }): VerifierResult {
  return {
    score: partial.success ? 1 : 0,
    reasons: [],
    missingRequirements: [],
    recommendedNextActions: [],
    usedLlm: false,
    ...partial,
  };
}

/** Inclusive containment test for a bounding box (corners in any order). */
export function boundsContains(bounds: Bounds, pos: Position): boolean {
  const lo = {
    x: Math.min(bounds.min.x, bounds.max.x),
    y: Math.min(bounds.min.y, bounds.max.y),
    z: Math.min(bounds.min.z, bounds.max.z),
  };
  const hi = {
    x: Math.max(bounds.min.x, bounds.max.x),
    y: Math.max(bounds.min.y, bounds.max.y),
    z: Math.max(bounds.min.z, bounds.max.z),
  };
  return (
    pos.x >= lo.x && pos.x <= hi.x &&
    pos.y >= lo.y && pos.y <= hi.y &&
    pos.z >= lo.z && pos.z <= hi.z
  );
}
