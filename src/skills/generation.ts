/**
 * The gated skill-generation pipeline.
 *
 * This is where the model's proposals meet the safety gates. Generating a skill
 * is NEVER just "run what the model wrote":
 *
 *   generate → static-validate → (refuse if unsafe) → sandbox dry-run test →
 *   verify with the proposed verifier → evaluate promotion
 *
 * A skill is only accepted when static validation passes, the sandbox test runs,
 * the verifier succeeds, and NO protection violation or unsafe-code attempt
 * occurred. Repeated protected-action attempts during repair quarantine the
 * skill as `unsafe` instead of repairing it forever.
 *
 * Everything is offline and server-free: the sandbox runs against a
 * {@link MockSkillContext} over a {@link MockWorld}, with a real
 * {@link ProtectionService} so protected regions/blocks are honored exactly as
 * in a live run.
 */

import type { Logger } from "../logger/index.js";
import type { Bounds, Position } from "../types/index.js";
import { ProtectionService } from "../safety/protectionService.js";
import type { ProtectionEvent } from "../safety/protectionService.js";
import type { ProtectedRegion } from "../safety/regions.js";
import {
  combineVerifiers,
  verifyBasicHouse,
  verifyBlockPlaced,
  verifyInventoryCount,
  verifyNoProtectionViolations,
  verifyReachedRegion,
  type VerificationInput,
  type Verifier,
  type VerifierResult,
} from "../verify/index.js";
import { MockWorld } from "./mockWorld.js";
import { MockSkillContext } from "./mockContext.js";
import { normalizeError, type NormalizedError } from "./errors.js";
import { validateGeneratedSkill } from "./staticValidation.js";
import { SandboxSkillRunner, DEFAULT_SANDBOX_LIMITS, type SandboxLimits } from "./sandboxRunner.js";
import { buildSkill } from "./storage.js";
import { applyPromotion, evaluatePromotion, type PromotionDecision } from "./promotion.js";
import { describeVerifier } from "./repair.js";
import { recordUnsafeAttempt, makeUnsafeAttempt } from "./unsafeAudit.js";
import type { SkillResult } from "./context.js";
import type { SkillArtifact, SkillFailure } from "./types.js";
import {
  GeneratorError,
  type GeneratedSkillProposal,
  type SkillGenerationRequest,
  type SkillGenerator,
  type TestScenarioProposal,
  type VerifierProposal,
} from "./generator.js";
import {
  applyRepair,
  RepairError,
  type RepairRequest,
  type SkillRepairer,
} from "./repair.js";

// --- proposal → verifier ---------------------------------------------------

function isPosition(v: unknown): v is Position {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as Position).x === "number" &&
    typeof (v as Position).y === "number" &&
    typeof (v as Position).z === "number"
  );
}

function isBounds(v: unknown): v is Bounds {
  return !!v && typeof v === "object" && isPosition((v as Bounds).min) && isPosition((v as Bounds).max);
}

/**
 * Build a deterministic {@link Verifier} from a {@link VerifierProposal}'s
 * criteria, always ANDed with a no-protection-violations gate so a skill that
 * "succeeded" by griefing fails verification.
 */
export function verifierFromProposal(v: VerifierProposal): Verifier {
  const c = v.criteria;
  const noViolations = verifyNoProtectionViolations();
  let base: Verifier | null = null;

  const item = (c.item ?? c.itemName ?? c.blockName) as string | undefined;
  if (item && typeof c.count === "number") {
    base = verifyInventoryCount(item, c.count);
  } else if (isBounds(c.bounds)) {
    base = verifyBasicHouse(c.bounds);
  } else if (isPosition(c.location)) {
    const r = 2;
    base = verifyReachedRegion({
      min: { x: c.location.x - r, y: c.location.y - r, z: c.location.z - r },
      max: { x: c.location.x + r, y: c.location.y + r, z: c.location.z + r },
    });
  } else if (isPosition(c.position) && typeof c.blockName === "string") {
    base = verifyBlockPlaced(c.position, c.blockName);
  }

  return base ? combineVerifiers(`gen:${v.type}`, [base, noViolations]) : noViolations;
}

// --- sandbox dry-run test --------------------------------------------------

/** Outcome of running a skill's stored source against its test scenario. */
export interface SandboxTestResult {
  ran: boolean;
  result: SkillResult | null;
  /** Normalized error if the run threw (including UNSAFE_CODE / protection refusals). */
  error: NormalizedError | null;
  verification: VerifierResult;
  protectionEvents: ProtectionEvent[];
  /** The world after the run, so callers can assert protected blocks survived. */
  world: MockWorld;
}

function worldFromScenario(scenario: TestScenarioProposal): MockWorld {
  return scenario.world ? new MockWorld({ blocks: scenario.world }) : new MockWorld();
}

/**
 * Dry-run a skill's stored source in the sandbox against its test scenario and a
 * real ProtectionService, then verify the post-run state. Never throws: a thrown
 * skill error is captured as a normalized error and the verification fails.
 */
export async function sandboxTestSkill(
  skill: SkillArtifact,
  scenario: TestScenarioProposal,
  verifier: VerifierProposal,
  opts: { regions?: ProtectedRegion[]; limits?: SandboxLimits } = {},
): Promise<SandboxTestResult> {
  const protectionEvents: ProtectionEvent[] = [];
  const protection = new ProtectionService({
    ...(opts.regions ? { regions: opts.regions } : {}),
    recordEvent: (e) => protectionEvents.push(e),
  });
  const world = worldFromScenario(scenario);
  const ctx = new MockSkillContext({
    protection,
    world,
    ...(scenario.position ? { position: scenario.position } : {}),
    ...(scenario.inventory ? { inventory: scenario.inventory } : {}),
    ...(scenario.searchRadius !== undefined ? { searchRadius: scenario.searchRadius } : {}),
  });

  const runner = new SandboxSkillRunner(opts.limits ?? DEFAULT_SANDBOX_LIMITS);

  let result: SkillResult | null = null;
  let error: NormalizedError | null = null;
  try {
    const out = await runner.run(skill, scenario.params, ctx);
    if (out && typeof out === "object") {
      result = {
        success: Boolean((out as Record<string, unknown>).success),
        summary: String((out as Record<string, unknown>).summary ?? ""),
      };
    }
  } catch (err) {
    error = normalizeError(err, { action: `sandbox ${skill.id}` });
  }

  const vInput: VerificationInput = {
    inventory: await ctx.getInventory(),
    world: ctx.world,
    position: await ctx.getPosition(),
    dimension: await ctx.getDimension(),
    protectionEvents,
  };
  const c = verifier.criteria;
  if (isBounds(c.bounds)) vInput.scan = await ctx.scanArea(c.bounds);

  const verification = await verifierFromProposal(verifier).verify(vInput);

  return { ran: error === null, result, error, verification, protectionEvents, world };
}

// --- generate + validate + test + promote ----------------------------------

export interface GenerationDeps {
  generator: SkillGenerator;
  /** Override sandbox limits (action cap / timeout). */
  sandboxLimits?: SandboxLimits;
  /** Protected regions to enforce during the sandbox test. */
  regions?: ProtectedRegion[];
  now?: number;
  logger?: Logger;
  /** Persist the unsafe-attempt audit trail. Default false (tests pass false). */
  persistAudit?: boolean;
}

export type GenerationOutcome =
  | { status: "rejected_invalid"; reason: GeneratorError["reason"]; message: string }
  | { status: "rejected_unsafe"; violations: string[]; proposal: GeneratedSkillProposal }
  | {
      status: "test_failed";
      skill: SkillArtifact;
      proposal: GeneratedSkillProposal;
      test: SandboxTestResult;
      promotion: PromotionDecision;
    }
  | {
      status: "generated";
      skill: SkillArtifact;
      proposal: GeneratedSkillProposal;
      test: SandboxTestResult;
      promotion: PromotionDecision;
    };

/** Build a fresh draft {@link SkillArtifact} from a validated proposal. */
function draftFromProposal(p: GeneratedSkillProposal, now: number): SkillArtifact {
  return buildSkill(
    {
      name: p.name,
      description: p.description,
      implementation: p.code,
      goalSchema: p.goalSchema,
      successVerifier: describeVerifier(p.verifier),
      preconditions: p.preconditions,
      requiredItems: p.requiredItems,
      requiredTools: p.requiredTools,
      tags: p.tags,
      examples: [{ goal: p.testScenario.description || p.description, params: p.testScenario.params }],
      status: "draft",
    },
    now,
  );
}

/**
 * Generate a skill for a request, then run it through every gate. Returns a
 * structured outcome; it NEVER executes code that fails static validation.
 */
export async function generateAndValidateSkill(
  request: SkillGenerationRequest,
  deps: GenerationDeps,
): Promise<GenerationOutcome> {
  const now = deps.now ?? Date.now();

  // 1) Generate (verifier-first rule enforced inside the generator/parser).
  let proposal: GeneratedSkillProposal;
  try {
    proposal = await deps.generator.generate(request);
  } catch (err) {
    if (err instanceof GeneratorError) {
      deps.logger?.warn(`skill generation rejected (${err.reason}): ${err.message}`);
      return { status: "rejected_invalid", reason: err.reason, message: err.message };
    }
    const message = (err as Error).message;
    deps.logger?.warn(`skill generation failed: ${message}`);
    return { status: "rejected_invalid", reason: "unknown", message };
  }

  // 2) Static validation. NEVER execute code that fails.
  const validation = validateGeneratedSkill(proposal.code);
  if (!validation.valid) {
    recordUnsafeAttempt(
      makeUnsafeAttempt({
        phase: "generation",
        skill: proposal.name,
        violations: validation.violations,
        source: proposal.code,
        now,
      }),
      { ...(deps.persistAudit ? { persist: true } : {}), ...(deps.logger ? { logger: deps.logger } : {}) },
    );
    return { status: "rejected_unsafe", violations: validation.violations, proposal };
  }

  // 3) Sandbox dry-run + verify.
  const skill = draftFromProposal(proposal, now);
  const test = await sandboxTestSkill(skill, proposal.testScenario, proposal.verifier, {
    ...(deps.regions ? { regions: deps.regions } : {}),
    ...(deps.sandboxLimits ? { limits: deps.sandboxLimits } : {}),
  });

  // 4) Promotion gate.
  const promotion = evaluatePromotion(skill, {
    verification: test.verification,
    protectionEvents: test.protectionEvents,
  });

  if (promotion.promoted) {
    return {
      status: "generated",
      skill: applyPromotion(skill, promotion, now),
      proposal,
      test,
      promotion,
    };
  }
  return {
    status: "test_failed",
    skill: applyPromotion(skill, promotion, now),
    proposal,
    test,
    promotion,
  };
}

// --- repair loop -----------------------------------------------------------

export interface RepairAttemptRecord {
  attempt: number;
  version: number;
  summary: string;
  /** Static-validation violations, when the patch was rejected unsafe. */
  unsafeViolations: string[] | null;
  test: SandboxTestResult | null;
  promotion: PromotionDecision | null;
}

export interface RepairLoopResult {
  status: "repaired" | "exhausted" | "unsafe" | "rejected_unsafe" | "error";
  finalSkill: SkillArtifact;
  attempts: RepairAttemptRecord[];
  message: string;
}

export interface RepairLoopDeps {
  repairer: SkillRepairer;
  /** The scenario + verifier used to sandbox-test each patched version. */
  testScenario: TestScenarioProposal;
  verifier: VerifierProposal;
  regions?: ProtectedRegion[];
  sandboxLimits?: SandboxLimits;
  maxAttempts: number;
  now?: number;
  logger?: Logger;
  persistAudit?: boolean;
}

/** First protection-related failure code from a test result, if any. */
function protectionFailureCode(test: SandboxTestResult): SkillFailure["code"] | null {
  const denied = test.protectionEvents.find(
    (e) => e.decision === "denied" || e.decision === "allowed_by_override",
  );
  if (denied) {
    if (test.error?.code === "PROTECTED_BLOCK_VIOLATION") return "PROTECTED_BLOCK_VIOLATION";
    return "PROTECTED_REGION_VIOLATION";
  }
  return null;
}

/**
 * Repair a failing skill, re-validating and sandbox-testing each patch. Stops as
 * soon as a patched version passes promotion ("repaired"), or quarantines the
 * skill as "unsafe" if it repeatedly attempts protected actions, or gives up
 * after `maxAttempts` ("exhausted"). A patch that fails static validation is
 * never executed and is logged as an unsafe attempt.
 */
export async function runRepairLoop(
  skill: SkillArtifact,
  initial: Omit<RepairRequest, "skill">,
  deps: RepairLoopDeps,
): Promise<RepairLoopResult> {
  const now = deps.now ?? Date.now();
  const attempts: RepairAttemptRecord[] = [];
  let current = skill;
  let evidence: Omit<RepairRequest, "skill"> = initial;
  let unsafeStreak = 0;

  for (let attempt = 1; attempt <= deps.maxAttempts; attempt++) {
    // Ask the model for a patch.
    let patch;
    try {
      patch = await deps.repairer.repair({ skill: current, ...evidence });
    } catch (err) {
      if (err instanceof RepairError) {
        return {
          status: "error",
          finalSkill: current,
          attempts,
          message: `repair failed (${err.reason}): ${err.message}`,
        };
      }
      return { status: "error", finalSkill: current, attempts, message: `repair failed: ${(err as Error).message}` };
    }

    // Re-validate the patch; never execute unsafe code.
    const validation = validateGeneratedSkill(patch.code);
    if (!validation.valid) {
      unsafeStreak++;
      recordUnsafeAttempt(
        makeUnsafeAttempt({
          phase: "repair",
          skill: current.name,
          violations: validation.violations,
          source: patch.code,
          now,
        }),
        { ...(deps.persistAudit ? { persist: true } : {}), ...(deps.logger ? { logger: deps.logger } : {}) },
      );
      attempts.push({
        attempt,
        version: current.version,
        summary: patch.summary,
        unsafeViolations: validation.violations,
        test: null,
        promotion: null,
      });
      evidence = {
        ...evidence,
        notes: [...(evidence.notes ?? []), `previous patch rejected (unsafe): ${validation.violations.join("; ")}`],
      };
      continue;
    }
    unsafeStreak = 0;

    // Apply (version++), sandbox-test, and evaluate promotion. The patched
    // skill carries the prior failure history so cumulative protected-action
    // attempts can cross the unsafe threshold.
    const patched = applyRepair(current, patch, now);
    const verifier = patch.verifier ?? deps.verifier;
    const test = await sandboxTestSkill(patched, deps.testScenario, verifier, {
      ...(deps.regions ? { regions: deps.regions } : {}),
      ...(deps.sandboxLimits ? { limits: deps.sandboxLimits } : {}),
    });
    const promotion = evaluatePromotion(patched, {
      verification: test.verification,
      protectionEvents: test.protectionEvents,
    });

    attempts.push({
      attempt,
      version: patched.version,
      summary: patch.summary,
      unsafeViolations: null,
      test,
      promotion,
    });

    if (promotion.markedUnsafe) {
      return {
        status: "unsafe",
        finalSkill: applyPromotion(patched, promotion, now),
        attempts,
        message: promotion.reasons.join("; "),
      };
    }

    if (test.verification.success && promotion.promoted) {
      return {
        status: "repaired",
        finalSkill: applyPromotion(patched, promotion, now),
        attempts,
        message: `repaired on attempt ${attempt} (v${patched.version})`,
      };
    }

    // Carry the failure forward so protection attempts accumulate.
    const failCode = protectionFailureCode(test) ?? test.error?.code ?? "VERIFICATION_FAILED";
    const withFailure: SkillArtifact = {
      ...patched,
      failureHistory: [
        ...patched.failureHistory,
        {
          timestamp: now,
          code: failCode,
          message:
            test.error?.message ??
            (test.verification.missingRequirements.join("; ") || "verification failed"),
          version: patched.version,
        },
      ],
    };
    current = withFailure;
    evidence = {
      goalText: evidence.goalText,
      observations: test.result?.observations ?? [],
      errors: test.error ? [test.error] : [],
      verifierFailureReasons: test.verification.missingRequirements,
      protectionViolations: test.protectionEvents.filter(
        (e) => e.decision === "denied" || e.decision === "allowed_by_override",
      ),
      ...(evidence.notes ? { notes: evidence.notes } : {}),
    };
  }

  if (unsafeStreak > 0 && attempts.every((a) => a.unsafeViolations !== null)) {
    return {
      status: "rejected_unsafe",
      finalSkill: current,
      attempts,
      message: "every repair attempt produced unsafe code",
    };
  }
  return {
    status: "exhausted",
    finalSkill: current,
    attempts,
    message: `gave up after ${deps.maxAttempts} repair attempt(s)`,
  };
}
