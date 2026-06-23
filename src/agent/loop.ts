/**
 * The Voyager-like agent run loop.
 *
 *   user goal
 *     → planner decomposes it into typed subgoals
 *     → skill selector searches approved skills for each subgoal
 *     → if no adequate skill exists, mark "skill generation needed"
 *       (do not generate unless ENABLE_SKILL_GENERATION=true)
 *     → skill runner executes the selected skill (mock/dry-run by default)
 *     → the environment observer records inventory/position/blocks/chat/errors
 *     → the verifier checks whether the subgoal met its stated criteria
 *       (a protection violation always fails verification)
 *     → on failure the error analyzer summarizes the cause
 *     → repeat per subgoal up to max attempts, until max steps reached
 *     → store a rich {@link AgentRunRecord}
 *
 * Dry-run-first: execution defaults to a {@link MockSkillRunner} over a
 * {@link MockSkillContext}. Nothing touches a live world unless a live runner is
 * explicitly supplied. The LLM (when used) only plans — deterministic code
 * executes and verifies.
 */

import type { Config } from "../config/index.js";
import type { Logger } from "../logger/index.js";
import type { Bounds, Position } from "../types/index.js";
import { ensureDataDirs } from "../storage/paths.js";
import { makeId } from "./ids.js";
import { parseGoal } from "./goalParser.js";
import { createProtectionService } from "../safety/factory.js";
import { appendProtectionEvent } from "../safety/protectionEvents.js";
import type { ProtectionEvent, ProtectionService } from "../safety/protectionService.js";
import type { RegionConfig } from "../safety/regions.js";
import { MockWorld } from "../skills/mockWorld.js";
import { MockSkillContext } from "../skills/mockContext.js";
import type { ExecutionContext } from "../skills/context.js";
import { appendObservation, type StructuredObservation } from "../skills/observations.js";
import { normalizeError, type NormalizedError } from "../skills/errors.js";
import { SkillStorage } from "../skills/storage.js";
import { BUILTIN_SKILLS, BUILTIN_IMPL_BY_ID } from "../skills/builtins/index.js";
import { selectBestSkill } from "../skills/selector.js";
import { DefaultSkillRunner } from "../skills/sandboxRunner.js";
import { generateAndValidateSkill } from "../skills/generation.js";
import type { SkillGenerator } from "../skills/generator.js";
import type { SkillArtifact } from "../skills/types.js";
import {
  combineVerifiers,
  verifyBasicHouse,
  verifyInventoryCount,
  verifyNoProtectionViolations,
  verifyReachedRegion,
  type VerificationInput,
  type Verifier,
  type VerifierResult,
} from "../verify/index.js";
import { makeMockPlanner, type Plan, type PlanSubgoal, type Planner } from "../planner/index.js";
import type { SkillRunner } from "./skillRunner.js";
import { analyzeFailure } from "./errorAnalyzer.js";
import {
  saveRunRecord,
  type AgentRunRecord,
  type SubgoalAttempt,
} from "./runRecord.js";

/** Dependencies a context factory needs to wire itself into a run. */
export interface ContextFactoryDeps {
  protection: ProtectionService;
  observationSink: (obs: StructuredObservation) => void;
  goalId: string;
}

/**
 * Builds the {@link ExecutionContext} the loop drives. The default builds a
 * {@link MockSkillContext} over an in-memory world (dry-run); the live bot
 * supplies one that builds a {@link import("../live/liveContext.js").LiveSkillContext}
 * bound to a real adapter. Either way the loop is identical.
 */
export type ExecutionContextFactory = (deps: ContextFactoryDeps) => ExecutionContext;

export interface RunAgentOptions {
  goalText: string;
  config: Config;
  logger: Logger;
  /**
   * Build the execution context (perception + Safe API). Defaults to a mock
   * context over an in-memory world. Supply a live-bot-backed factory to run a
   * goal against a real server (requires ENABLE_LIVE_EXECUTION + an explicit
   * runner with mode "live").
   */
  makeContext?: ExecutionContextFactory;
  /** Planner to decompose the goal. Defaults to the deterministic mock planner. */
  planner?: Planner;
  /**
   * Skill generator (Run 6). Only consulted when ENABLE_SKILL_GENERATION=true and
   * a subgoal has no matching approved skill. Omitted by default, so offline runs
   * never generate — they only flag the need.
   */
  skillGenerator?: SkillGenerator;
  /** Skill execution backend. Defaults to a runner that sandboxes non-built-ins. */
  runner?: SkillRunner;
  /** Skills available for selection. Defaults to disk skills + built-ins. */
  skills?: readonly SkillArtifact[];
  /** Seed world for the shared mock context (dry-run). */
  world?: MockWorld;
  /** Seed inventory for the shared mock context. */
  inventory?: Record<string, number>;
  /** Search radius for gather/find in the mock context. Default 64. */
  searchRadius?: number;
  /** Pre-loaded protection region config (avoids a disk read in tests). */
  regionConfig?: RegionConfig;
  /** Per-run request to disable protection (only with the config two-key). */
  disableProtection?: boolean;
  /** Override the clock (also drives observation timestamps) for tests. */
  now?: number;
  /** Cap on executed steps. Defaults to config.limits.maxGoalSteps. */
  maxSteps?: number;
  /** Per-subgoal attempt cap. Defaults to config.limits.maxSkillRepairAttempts + 1. */
  maxAttempts?: number;
  /** Persist the run record + JSONL logs. Default true (tests pass false). */
  persist?: boolean;
}

// --- subgoal → params / verifier ------------------------------------------

function asPosition(v: unknown): Position | null {
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.x === "number" && typeof o.y === "number" && typeof o.z === "number") {
      return { x: o.x, y: o.y, z: o.z };
    }
  }
  return null;
}

function asBounds(v: unknown): Bounds | null {
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const min = asPosition(o.min);
    const max = asPosition(o.max);
    if (min && max) return { min, max };
  }
  return null;
}

/** Build the JSON params a skill is invoked with, from a subgoal's criteria. */
export function paramsForSubgoal(sg: PlanSubgoal): Record<string, unknown> {
  const c = sg.successCriteria;
  const params: Record<string, unknown> = { ...c };
  const count = typeof c.count === "number" ? c.count : 1;
  switch (sg.type) {
    case "gather":
      params.blockName = c.item ?? c.blockName ?? "oak_log";
      params.count = count;
      break;
    case "craft":
    case "smelt":
      params.itemName = c.item ?? c.itemName ?? "";
      params.count = count;
      break;
    case "navigate": {
      const loc = asPosition(c.location) ?? asPosition(c) ?? { x: 0, y: 64, z: 0 };
      params.x = loc.x;
      params.y = loc.y;
      params.z = loc.z;
      break;
    }
    case "verify":
      if (c.item) params.itemName = c.item;
      break;
    default:
      break;
  }
  return params;
}

/**
 * Build the verifier for a subgoal, ANDed with a no-protection-violations gate.
 * The gate guarantees a subgoal that only "succeeded" by touching a protected
 * region/block fails verification.
 */
export function buildSubgoalVerifier(
  sg: PlanSubgoal,
  output: Record<string, unknown> | null,
): Verifier {
  const c = sg.successCriteria;
  const noViolations = verifyNoProtectionViolations();
  let base: Verifier | null = null;

  switch (sg.type) {
    case "gather":
    case "craft":
    case "smelt": {
      const item = (c.item ?? c.blockName ?? c.itemName) as string | undefined;
      if (item && typeof c.count === "number") base = verifyInventoryCount(item, c.count);
      break;
    }
    case "navigate": {
      const loc = asPosition(c.location) ?? asPosition(c);
      if (loc) {
        const r = 2;
        base = verifyReachedRegion({
          min: { x: loc.x - r, y: loc.y - r, z: loc.z - r },
          max: { x: loc.x + r, y: loc.y + r, z: loc.z + r },
        });
      }
      break;
    }
    case "build": {
      const bounds = asBounds(c.bounds) ?? asBounds(output?.bounds);
      if (bounds) base = verifyBasicHouse(bounds);
      break;
    }
    case "verify": {
      const bounds = asBounds(c.bounds) ?? asBounds(output?.bounds);
      if (bounds) base = verifyBasicHouse(bounds);
      else if (c.item && typeof c.count === "number") base = verifyInventoryCount(String(c.item), c.count);
      break;
    }
    default:
      break;
  }

  return base
    ? combineVerifiers(`${sg.type}:${sg.id}`, [base, noViolations])
    : noViolations;
}

// --- default offline scene -------------------------------------------------

/**
 * A small, deterministic mock scene for offline dry-runs: a stand of harvestable
 * oak near spawn plus a generous building inventory, so a goal like
 * "build a starter house" produces a satisfying dry-run without a real world.
 */
export function defaultScene(): { world: MockWorld; inventory: Record<string, number> } {
  const blocks: Record<string, string> = {};
  for (let t = 0; t < 8; t++) {
    const x = 16 + t * 2;
    const z = 16;
    blocks[`${x},64,${z}`] = "oak_log";
    blocks[`${x},65,${z}`] = "oak_log";
    blocks[`${x},66,${z}`] = "oak_log";
    blocks[`${x},67,${z}`] = "oak_leaves";
  }
  return {
    world: new MockWorld({ blocks }),
    inventory: {
      oak_planks: 256,
      oak_door: 8,
      torch: 32,
      crafting_table: 8,
      cobblestone: 256,
    },
  };
}

function mergedApprovedSkills(): SkillArtifact[] {
  const storage = new SkillStorage();
  const disk = storage.list();
  const diskIds = new Set(disk.map((s) => s.id));
  const out: SkillArtifact[] = [];
  for (const meta of disk) {
    const full = storage.load(meta.id);
    if (full) out.push(full);
  }
  for (const b of BUILTIN_SKILLS) if (!diskIds.has(b.id)) out.push(b);
  return out;
}

/**
 * Try to generate a skill for a subgoal through the gated pipeline. Returns the
 * generated artifact only when it passed every gate (static validation, sandbox
 * test, verifier, no protection violations); otherwise null. Never throws.
 */
async function tryGenerateSkill(
  sg: PlanSubgoal,
  generator: SkillGenerator,
  deps: { regions?: RegionConfig["regions"]; persistAudit?: boolean; now: number; logger: Logger },
): Promise<SkillArtifact | null> {
  const outcome = await generateAndValidateSkill(
    {
      subgoalId: sg.id,
      goalText: sg.description,
      type: sg.type,
      successCriteria: sg.successCriteria,
    },
    {
      generator,
      ...(deps.regions ? { regions: deps.regions } : {}),
      ...(deps.persistAudit ? { persistAudit: true } : {}),
      now: deps.now,
      logger: deps.logger,
    },
  );
  if (outcome.status === "generated") return outcome.skill;
  deps.logger.warn(
    `skill generation for ${sg.id} did not pass the gates: ${outcome.status}` +
      ("message" in outcome ? ` (${outcome.message})` : ""),
  );
  return null;
}

// --- the loop --------------------------------------------------------------

/**
 * Plan and (dry-)run a goal, producing a rich {@link AgentRunRecord}. Default
 * behavior is a fully offline mock run; nothing acts in a live world.
 */
export async function runAgentGoal(opts: RunAgentOptions): Promise<AgentRunRecord> {
  const { config, logger } = opts;
  const persist = opts.persist ?? true;
  const now = opts.now ?? Date.now();
  if (persist) ensureDataDirs();

  const runId = makeId("run");
  const log = logger.child(`run:${runId}`);
  const goal = parseGoal(opts.goalText, now);

  const planner = opts.planner ?? makeMockPlanner();
  const runner = opts.runner ?? new DefaultSkillRunner(BUILTIN_IMPL_BY_ID);
  // Library is mutable: a freshly generated skill is added so it can be run and
  // re-selected within the same run.
  const library: SkillArtifact[] = [...(opts.skills ?? mergedApprovedSkills())];

  const protectionEvents: ProtectionEvent[] = [];
  const observations: StructuredObservation[] = [];

  const protection = createProtectionService(config, {
    disableProtection: opts.disableProtection ?? false,
    ...(opts.regionConfig ? { regionConfig: opts.regionConfig } : {}),
    recordEvent: (e) => {
      protectionEvents.push(e);
      if (persist) appendProtectionEvent(runId, e);
    },
  });

  const observationSink = (o: StructuredObservation): void => {
    observations.push(o);
    if (persist) appendObservation(runId, o);
  };

  const defaultMockContext: ExecutionContextFactory = ({ protection: p, observationSink: sink, goalId }) => {
    const scene = defaultScene();
    return new MockSkillContext({
      protection: p,
      world: opts.world ?? scene.world,
      inventory: opts.inventory ?? scene.inventory,
      searchRadius: opts.searchRadius ?? 64,
      goalId,
      ...(opts.now !== undefined ? { clock: () => now } : {}),
      observationSink: sink,
    });
  };

  const ctx: ExecutionContext = (opts.makeContext ?? defaultMockContext)({
    protection,
    observationSink,
    goalId: goal.id,
  });

  // --- plan (fail closed) --------------------------------------------------
  let plan: Plan;
  try {
    plan = await planner.plan({
      goalText: goal.text,
      goalKind: goal.kind,
      ...(goal.target ? { target: goal.target } : {}),
      availableSkills: library
        .filter((s) => s.status === "approved")
        .map((s) => ({ id: s.id, name: s.name, description: s.description, tags: s.tags })),
    });
  } catch (err) {
    const normalized = normalizeError(err, { action: "plan" });
    log.error(`Planning failed: ${normalized.message}`);
    const record = finalizeRecord({
      runId,
      goal,
      plannerName: planner.name,
      runner,
      protectionDisabled: protection.protectionDisabled,
      plan: emptyPlan(goal.text, goal.kind),
      selectedSkills: [],
      generatedSkills: [],
      attempts: [],
      observations,
      protectionEvents,
      verifierOutput: null,
      status: "aborted",
      reason: `planning failed: ${normalized.message}`,
      succeeded: 0,
      total: 0,
      startedAt: now,
      finishedAt: opts.now ?? Date.now(),
    });
    if (persist) saveRunRecord(record);
    return record;
  }

  log.info(`Planned ${plan.subgoals.length} subgoal(s) for a ${goal.kind} goal via ${planner.name}.`);

  const maxSteps = opts.maxSteps ?? config.limits.maxGoalSteps;
  const maxAttempts = opts.maxAttempts ?? config.limits.maxSkillRepairAttempts + 1;

  const attempts: SubgoalAttempt[] = [];
  const selectedSkills = new Set<string>();
  const generatedSkills: string[] = [];
  let succeeded = 0;
  let steps = 0;
  let aborted = false;
  let lastVerification: VerifierResult | null = null;

  for (const sg of plan.subgoals) {
    if (aborted) break;
    let attemptNo = 0;
    let done = false;

    while (attemptNo < maxAttempts) {
      if (steps >= maxSteps) {
        aborted = true;
        break;
      }
      steps++;
      attemptNo++;

      let best = await selectBestSkill(library, {
        query: sg.description,
        preferredSkill: sg.preferredSkill,
        type: sg.type,
      });

      // --- no adequate skill: generate (if enabled) or mark needed ---------
      if (!best) {
        const genEnabled = config.features.skillGeneration;

        if (genEnabled && opts.skillGenerator) {
          const generated = await tryGenerateSkill(sg, opts.skillGenerator, {
            ...(opts.regionConfig ? { regions: opts.regionConfig.regions } : {}),
            ...(persist ? { persistAudit: true } : {}),
            now,
            logger: log,
          });
          if (generated) {
            library.push(generated);
            if (persist) new SkillStorage().save(generated);
            generatedSkills.push(generated.id);
            log.info(`Generated skill ${generated.id} for subgoal ${sg.id} (status ${generated.status}).`);
            best = { skill: generated, score: 100, matchedBy: [], reasons: ["freshly generated skill"] };
            // fall through to execution below with the new skill selected
          }
        }

        if (!best) {
          if (genEnabled && opts.skillGenerator) generatedSkills.push(`${sg.id}:${sg.type}:rejected`);
          attempts.push({
            subgoalId: sg.id,
            description: sg.description,
            type: sg.type,
            attempt: attemptNo,
            skillId: null,
            skillGenerationNeeded: true,
            status: "skill_generation_needed",
            output: null,
            verification: null,
            error: null,
            analysis: {
              category: "missing_precondition",
              summary:
                genEnabled && opts.skillGenerator
                  ? "no approved skill matched and generation did not yield a verifiable, safe skill"
                  : genEnabled
                    ? "no approved skill matched; ENABLE_SKILL_GENERATION is on but no generator was supplied to this run"
                    : "no approved skill matched this subgoal; set ENABLE_SKILL_GENERATION=true to allow generating one",
              normalized: null,
              retryable: false,
              recommendedNextActions: ["author or generate a skill that satisfies this subgoal"],
            },
          });
          log.warn(`Subgoal ${sg.id} (${sg.type}): no approved skill — skill generation needed.`);
          break; // retrying without a skill cannot help
        }
      }

      const skill = best.skill;
      selectedSkills.add(skill.id);
      const params = paramsForSubgoal(sg);
      const eventsBefore = protectionEvents.length;

      let output: Record<string, unknown> | null = null;
      let normalized: NormalizedError | null = null;
      try {
        const out = await runner.run(skill, params, ctx);
        output = (out ?? null) as Record<string, unknown> | null;
      } catch (err) {
        normalized = normalizeError(err, { action: `${sg.type}:${skill.id}` });
      }
      const attemptEvents = protectionEvents.slice(eventsBefore);

      // --- execution threw -------------------------------------------------
      if (normalized) {
        const analysis = analyzeFailure({ error: normalized, protectionEvents: attemptEvents });
        attempts.push({
          subgoalId: sg.id,
          description: sg.description,
          type: sg.type,
          attempt: attemptNo,
          skillId: skill.id,
          skillGenerationNeeded: false,
          status: "failed",
          output,
          verification: null,
          error: normalized,
          analysis,
        });
        log.warn(`Subgoal ${sg.id} attempt ${attemptNo} failed: ${analysis.summary}`);
        if (analysis.retryable && attemptNo < maxAttempts) continue;
        break;
      }

      // --- verify ----------------------------------------------------------
      const verifier = buildSubgoalVerifier(sg, output);
      const bounds = asBounds(sg.successCriteria.bounds) ?? asBounds(output?.bounds);
      const vInput: VerificationInput = {
        inventory: await ctx.getInventory(),
        world: ctx.world,
        position: await ctx.getPosition(),
        dimension: await ctx.getDimension(),
        protectionEvents: attemptEvents,
        ...(bounds ? { scan: await ctx.scanArea(bounds) } : {}),
      };
      const verification = await verifier.verify(vInput);
      lastVerification = verification;

      if (verification.success) {
        attempts.push({
          subgoalId: sg.id,
          description: sg.description,
          type: sg.type,
          attempt: attemptNo,
          skillId: skill.id,
          skillGenerationNeeded: false,
          status: "succeeded",
          output,
          verification,
          error: null,
          analysis: null,
        });
        succeeded++;
        done = true;
        log.info(`Subgoal ${sg.id} (${sg.type}) succeeded via ${skill.id} (score ${verification.score.toFixed(2)}).`);
        break;
      }

      const analysis = analyzeFailure({
        verification,
        protectionEvents: attemptEvents,
        usedLlm: verification.usedLlm,
      });
      attempts.push({
        subgoalId: sg.id,
        description: sg.description,
        type: sg.type,
        attempt: attemptNo,
        skillId: skill.id,
        skillGenerationNeeded: false,
        status: "failed",
        output,
        verification,
        error: null,
        analysis,
      });
      log.warn(`Subgoal ${sg.id} attempt ${attemptNo} did not verify: ${analysis.summary}`);
      if (attemptNo < maxAttempts) continue;
      break;
    }

    void done;
  }

  const total = plan.subgoals.length;
  const success = !aborted && succeeded === total && total > 0;
  const status: AgentRunRecord["status"] = aborted ? "aborted" : success ? "succeeded" : "failed";
  const reason = aborted
    ? `aborted after reaching the step budget (${maxSteps} steps)`
    : success
      ? `all ${total} subgoal(s) verified`
      : `${succeeded}/${total} subgoal(s) verified`;

  const record = finalizeRecord({
    runId,
    goal,
    plannerName: planner.name,
    runner,
    protectionDisabled: protection.protectionDisabled,
    plan,
    selectedSkills: [...selectedSkills],
    generatedSkills,
    attempts,
    observations,
    protectionEvents,
    verifierOutput: lastVerification,
    status,
    reason,
    succeeded,
    total,
    startedAt: now,
    finishedAt: opts.now ?? Date.now(),
  });

  if (persist) saveRunRecord(record);
  log.info(`Run ${runId} ${status}: ${reason}.`);
  return record;
}

// --- helpers ---------------------------------------------------------------

function emptyPlan(goalText: string, _kind: "concrete" | "fuzzy"): Plan {
  return {
    goal: goalText,
    assumptions: [],
    subgoals: [
      { id: "s0", description: goalText, type: "custom", successCriteria: {}, preferredSkill: null },
    ],
    verificationStrategy: { type: "deterministic", criteria: {} },
  };
}

interface FinalizeInput {
  runId: string;
  goal: { text: string; kind: "concrete" | "fuzzy" };
  plannerName: string;
  runner: SkillRunner;
  protectionDisabled: boolean;
  plan: Plan;
  selectedSkills: string[];
  generatedSkills: string[];
  attempts: SubgoalAttempt[];
  observations: StructuredObservation[];
  protectionEvents: ProtectionEvent[];
  verifierOutput: VerifierResult | null;
  status: AgentRunRecord["status"];
  reason: string;
  succeeded: number;
  total: number;
  startedAt: number;
  finishedAt: number;
}

function finalizeRecord(i: FinalizeInput): AgentRunRecord {
  return {
    schemaVersion: 2,
    runId: i.runId,
    userGoal: i.goal.text,
    goalKind: i.goal.kind,
    planner: i.plannerName,
    mode: i.runner.mode,
    liveExecution: i.runner.mode === "live",
    protectionDisabled: i.protectionDisabled,
    plan: i.plan,
    selectedSkills: i.selectedSkills,
    generatedSkills: i.generatedSkills,
    attempts: i.attempts,
    observations: i.observations,
    protectionEvents: i.protectionEvents,
    verifierOutput: i.verifierOutput,
    finalResult: {
      success: i.status === "succeeded",
      reason: i.reason,
      subgoalsSucceeded: i.succeeded,
      subgoalsTotal: i.total,
    },
    status: i.status,
    startedAt: i.startedAt,
    finishedAt: i.finishedAt,
  };
}
