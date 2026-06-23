/**
 * Error analyzer.
 *
 * When a subgoal attempt fails, the loop needs a stable, human-readable summary
 * to record and to drive any future repair loop. The analyzer maps the Run-3
 * normalized error vocabulary (and protection/verifier signals) onto the
 * higher-level failure categories called for by the run loop:
 *
 *   execution error · missing precondition · bad pathing · missing item ·
 *   incorrect recipe · unreachable target · timeout · fuzzy-goal failure ·
 *   unsafe code attempt · protected-region violation
 *
 * It does not throw and does not guess wildly: it leans on the already-normalized
 * {@link NormalizedError} code, with protection events taking precedence (a denied
 * action is always reported as a protection violation).
 */

import type { ProtectionEvent } from "../safety/protectionService.js";
import type { NormalizedError, NormalizedErrorCode } from "../skills/errors.js";
import { repairHintFor } from "../skills/errors.js";
import type { VerifierResult } from "../verify/index.js";

/** The loop-level failure categories. */
export type AnalyzedCategory =
  | "execution_error"
  | "missing_precondition"
  | "bad_pathing"
  | "missing_item"
  | "incorrect_recipe"
  | "unreachable_target"
  | "timeout"
  | "fuzzy_goal_failure"
  | "unsafe_code_attempt"
  | "protected_region_violation";

export interface ErrorAnalysis {
  category: AnalyzedCategory;
  /** One-line, human-readable summary. */
  summary: string;
  /** The underlying normalized error, when there was a thrown failure. */
  normalized: NormalizedError | null;
  /** Whether a retry/repair could plausibly help. */
  retryable: boolean;
  /** Concrete next steps (from the verifier and/or the repair hint). */
  recommendedNextActions: string[];
}

const CODE_TO_CATEGORY: Record<NormalizedErrorCode, AnalyzedCategory> = {
  PATHFINDING_FAILED: "bad_pathing",
  BLOCK_NOT_FOUND: "unreachable_target",
  TOOL_MISSING: "missing_precondition",
  RECIPE_MISSING: "incorrect_recipe",
  CRAFTING_FAILED: "incorrect_recipe",
  INVENTORY_FULL: "missing_precondition",
  ITEM_MISSING: "missing_item",
  TIMEOUT: "timeout",
  UNSAFE_CODE: "unsafe_code_attempt",
  TYPECHECK_FAILED: "execution_error",
  RUNTIME_EXCEPTION: "execution_error",
  VERIFICATION_FAILED: "execution_error",
  FUZZY_GOAL_FAILED: "fuzzy_goal_failure",
  PROTECTED_REGION_VIOLATION: "protected_region_violation",
  PROTECTED_BLOCK_VIOLATION: "protected_region_violation",
  UNKNOWN: "execution_error",
};

/** Categories that are not worth auto-retrying without a code/plan change. */
const NON_RETRYABLE: ReadonlySet<AnalyzedCategory> = new Set([
  "unsafe_code_attempt",
  "protected_region_violation",
  "incorrect_recipe",
]);

function hasProtectionViolation(events: readonly ProtectionEvent[]): boolean {
  return events.some((e) => e.decision === "denied" || e.decision === "allowed_by_override");
}

export interface AnalyzeInput {
  error?: NormalizedError | null;
  verification?: VerifierResult | null;
  protectionEvents?: readonly ProtectionEvent[];
  /** Whether the verification strategy used an LLM (fuzzy goal). */
  usedLlm?: boolean;
}

/**
 * Summarize a failed attempt. Precedence: a protection violation > a thrown
 * normalized error > a failed verifier verdict.
 */
export function analyzeFailure(input: AnalyzeInput): ErrorAnalysis {
  const events = input.protectionEvents ?? [];

  // 1) Protection violations dominate — a skill that griefed cannot "succeed".
  if (hasProtectionViolation(events)) {
    const v = events.find((e) => e.decision === "denied" || e.decision === "allowed_by_override")!;
    return {
      category: "protected_region_violation",
      summary:
        `protection violation: ${v.decision} ${v.action} at ` +
        `${v.position.x},${v.position.y},${v.position.z}` +
        (v.matchedRegion ? ` (region ${v.matchedRegion})` : "") +
        (v.matchedRule ? ` (rule ${v.matchedRule})` : ""),
      normalized: input.error ?? null,
      retryable: false,
      recommendedNextActions: [
        "choose targets outside protected regions and avoid infrastructure blocks",
      ],
    };
  }

  // 2) A thrown, normalized execution error.
  if (input.error) {
    const category = CODE_TO_CATEGORY[input.error.code];
    return {
      category,
      summary: `${input.error.code}: ${input.error.message}`,
      normalized: input.error,
      retryable: !NON_RETRYABLE.has(category),
      recommendedNextActions: [input.error.repairHint ?? repairHintFor(input.error.code)],
    };
  }

  // 3) No throw, but the verifier rejected the result.
  if (input.verification && !input.verification.success) {
    const fuzzy = input.usedLlm || input.verification.usedLlm;
    return {
      category: fuzzy ? "fuzzy_goal_failure" : "execution_error",
      summary: fuzzy
        ? `fuzzy goal not satisfied (score ${input.verification.score.toFixed(2)})`
        : `verification failed: missing ${input.verification.missingRequirements.join(", ") || "criteria"}`,
      normalized: null,
      retryable: true,
      recommendedNextActions:
        input.verification.recommendedNextActions.length > 0
          ? input.verification.recommendedNextActions
          : ["re-attempt the subgoal addressing the missing requirements"],
    };
  }

  // 4) Fallback.
  return {
    category: "execution_error",
    summary: "unclassified failure",
    normalized: input.error ?? null,
    retryable: true,
    recommendedNextActions: ["inspect the run observations and retry"],
  };
}
