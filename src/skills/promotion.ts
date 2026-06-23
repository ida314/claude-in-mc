/**
 * Skill promotion rules.
 *
 * A skill earns trust by passing verification without griefing. The lifecycle
 * advances one stage at a time, draft → testing → approved, and promotion is
 * BLOCKED whenever:
 *
 *   - the success verifier did not pass, or
 *   - any protected-region / protected-block violation occurred during the
 *     attempt (a skill that "succeeded" only by touching a protected build must
 *     never be promoted), or
 *   - the skill has repeatedly attempted protected actions, in which case it is
 *     quarantined as `unsafe` and is no longer auto-runnable.
 *
 * This is pure decision logic ({@link evaluatePromotion}) plus a pure state
 * transition ({@link applyPromotion}); persistence is the caller's job.
 */

import type { ProtectionEvent } from "../safety/protectionService.js";
import type { VerifierResult } from "../verify/types.js";
import type { NormalizedErrorCode } from "./errors.js";
import type { SkillArtifact, SkillFailure, SkillLifecycleStatus } from "./types.js";

/**
 * How many cumulative protected-action attempts (across this attempt's events
 * plus the skill's failure history) mark a skill `unsafe`.
 */
export const UNSAFE_PROTECTION_ATTEMPT_THRESHOLD = 3;

/** The one-stage promotion path. Stages not present here do not auto-advance. */
const NEXT_STATUS: Partial<Record<SkillLifecycleStatus, SkillLifecycleStatus>> = {
  draft: "testing",
  testing: "approved",
};

const PROTECTION_FAILURE_CODES: ReadonlySet<NormalizedErrorCode> = new Set([
  "PROTECTED_REGION_VIOLATION",
  "PROTECTED_BLOCK_VIOLATION",
]);

/** Evidence gathered from a test/validation run of the skill. */
export interface PromotionEvidence {
  /** Result of running the skill's success verifier. */
  verification: VerifierResult;
  /** Protection decisions recorded during this attempt. */
  protectionEvents?: readonly ProtectionEvent[];
}

export interface PromotionDecision {
  from: SkillLifecycleStatus;
  to: SkillLifecycleStatus;
  /** True only when the status actually advanced toward `approved`. */
  promoted: boolean;
  /** True when promotion was withheld (tests failed or a violation occurred). */
  blocked: boolean;
  /** True when the skill was quarantined as unsafe. */
  markedUnsafe: boolean;
  /** Protection violations seen this attempt. */
  violationsThisRun: number;
  /** Cumulative protected-action attempts (this run + history). */
  cumulativeProtectionAttempts: number;
  reasons: string[];
}

/** Count protection violations in a set of recorded events. */
export function countViolations(events: readonly ProtectionEvent[] = []): number {
  return events.filter(
    (e) => e.decision === "denied" || e.decision === "allowed_by_override",
  ).length;
}

/** Count protection-related failures recorded in a skill's history. */
export function countProtectionFailures(history: readonly SkillFailure[]): number {
  return history.filter((f) => PROTECTION_FAILURE_CODES.has(f.code)).length;
}

/**
 * Decide whether `skill` may be promoted given fresh `evidence`. Pure: returns a
 * decision describing the transition (and why) without mutating anything.
 */
export function evaluatePromotion(
  skill: SkillArtifact,
  evidence: PromotionEvidence,
): PromotionDecision {
  const from = skill.status;
  const violationsThisRun = countViolations(evidence.protectionEvents);
  const cumulativeProtectionAttempts =
    violationsThisRun + countProtectionFailures(skill.failureHistory);

  const base = {
    from,
    violationsThisRun,
    cumulativeProtectionAttempts,
  };

  // 1) Repeated protected attempts -> quarantine as unsafe (terminal).
  if (cumulativeProtectionAttempts >= UNSAFE_PROTECTION_ATTEMPT_THRESHOLD) {
    return {
      ...base,
      to: "unsafe",
      promoted: false,
      blocked: true,
      markedUnsafe: true,
      reasons: [
        `repeatedly attempted protected actions (${cumulativeProtectionAttempts} >= ${UNSAFE_PROTECTION_ATTEMPT_THRESHOLD}) — quarantined as unsafe`,
      ],
    };
  }

  // Only draft/testing are eligible to advance.
  const next = NEXT_STATUS[from];
  if (!next) {
    return {
      ...base,
      to: from,
      promoted: false,
      blocked: true,
      markedUnsafe: false,
      reasons: [`status "${from}" is not eligible for automatic promotion`],
    };
  }

  // 2) Tests must pass.
  if (!evidence.verification.success) {
    return {
      ...base,
      to: from,
      promoted: false,
      blocked: true,
      markedUnsafe: false,
      reasons: [
        "verification did not pass",
        ...evidence.verification.missingRequirements.map((m) => `missing: ${m}`),
      ],
    };
  }

  // 3) Any protection violation this run blocks promotion outright.
  if (violationsThisRun > 0) {
    return {
      ...base,
      to: from,
      promoted: false,
      blocked: true,
      markedUnsafe: false,
      reasons: [
        `succeeded but ${violationsThisRun} protection violation(s) occurred — not promoting`,
      ],
    };
  }

  // 4) Clean pass -> advance one stage.
  return {
    ...base,
    to: next,
    promoted: true,
    blocked: false,
    markedUnsafe: false,
    reasons: [`verification passed with no protection violations: ${from} -> ${next}`],
  };
}

/**
 * Apply a promotion decision to a skill, returning a new artifact with the
 * updated status (and `updatedAt`). Does not bump `version`: a status change is
 * not a code revision. A no-op transition returns the skill unchanged.
 */
export function applyPromotion(
  skill: SkillArtifact,
  decision: PromotionDecision,
  now: number = Date.now(),
): SkillArtifact {
  if (decision.to === skill.status) return skill;
  return { ...skill, status: decision.to, updatedAt: now };
}
