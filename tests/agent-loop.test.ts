import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config/index.js";
import { createLogger } from "../src/logger/index.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { BUILTIN_SKILLS } from "../src/skills/builtins/index.js";
import type { SkillArtifact } from "../src/skills/types.js";
import type { ProtectionEvent } from "../src/safety/protectionService.js";
import type { ProtectedRegion } from "../src/safety/regions.js";
import { runAgentGoal, buildSubgoalVerifier } from "../src/agent/loop.js";
import { AgentRunRecordSchema } from "../src/agent/runRecord.js";
import type { Plan, Planner, PlanSubgoal } from "../src/planner/index.js";

const config = loadConfig({});
const logger = createLogger({ console: false });
const builtins = BUILTIN_SKILLS as readonly SkillArtifact[];

/** A fixed-plan planner for deterministic loop tests. */
function fixedPlanner(subgoals: PlanSubgoal[], goal = "test goal"): Planner {
  const plan: Plan = {
    goal,
    assumptions: [],
    subgoals,
    verificationStrategy: { type: "deterministic", criteria: {} },
  };
  return { name: "fixed", plan: () => Promise.resolve(plan) };
}

/** A small tree near spawn so a gather can succeed. */
function treeWorld(): MockWorld {
  return new MockWorld({
    blocks: {
      "5,64,5": "oak_log",
      "5,65,5": "oak_log",
      "5,66,5": "oak_log",
      "5,67,5": "oak_leaves",
    },
  });
}

// --- run record creation ---------------------------------------------------

test("run record is created with all required fields and validates", async () => {
  const record = await runAgentGoal({
    goalText: "gather 16 oak logs",
    config,
    logger,
    skills: builtins,
    persist: false,
    now: 1_000,
  });
  assert.equal(record.schemaVersion, 2);
  assert.ok(record.runId.startsWith("run_"));
  assert.equal(record.userGoal, "gather 16 oak logs");
  assert.ok(record.plan.subgoals.length > 0);
  assert.ok(Array.isArray(record.selectedSkills));
  assert.ok(Array.isArray(record.generatedSkills));
  assert.ok(Array.isArray(record.attempts));
  assert.ok(Array.isArray(record.observations));
  assert.ok(Array.isArray(record.protectionEvents));
  assert.ok(record.finalResult);
  assert.doesNotThrow(() => AgentRunRecordSchema.parse(record));
});

// --- loop executes mock skills ---------------------------------------------

test("agent loop selects and executes a mock skill", async () => {
  const planner = fixedPlanner([
    {
      id: "s1",
      description: "gather oak logs",
      type: "gather",
      successCriteria: { item: "oak_log", count: 3 },
      preferredSkill: "gather_block",
    },
  ]);
  const record = await runAgentGoal({
    goalText: "gather 3 oak logs",
    config,
    logger,
    planner,
    skills: builtins,
    world: treeWorld(),
    persist: false,
  });
  assert.equal(record.status, "succeeded");
  assert.ok(record.selectedSkills.includes("gather_block"));
  const attempt = record.attempts[0];
  assert.equal(attempt?.status, "succeeded");
  assert.equal(attempt?.skillId, "gather_block");
  assert.equal((attempt?.output?.gathered as number) >= 3, true);
});

// --- loop stops at max steps -----------------------------------------------

test("agent loop stops at the max-steps budget", async () => {
  const sub = (id: string): PlanSubgoal => ({
    id,
    description: "gather oak logs",
    type: "gather",
    successCriteria: { item: "oak_log", count: 1 },
    preferredSkill: "gather_block",
  });
  const planner = fixedPlanner([sub("s1"), sub("s2"), sub("s3")]);
  const record = await runAgentGoal({
    goalText: "gather a lot",
    config,
    logger,
    planner,
    skills: builtins,
    world: treeWorld(),
    persist: false,
    maxSteps: 1,
    maxAttempts: 5,
  });
  assert.equal(record.status, "aborted");
  assert.equal(record.attempts.length, 1); // only one step executed
  assert.match(record.finalResult.reason, /step budget/);
});

// --- protection violations cause verifier failure --------------------------

test("a protection violation makes the subgoal verifier fail", async () => {
  const sg: PlanSubgoal = {
    id: "s1",
    description: "gather oak logs",
    type: "gather",
    successCriteria: { item: "oak_log", count: 1 },
    preferredSkill: "gather_block",
  };
  const verifier = buildSubgoalVerifier(sg, null);
  const denied: ProtectionEvent = {
    timestamp: new Date(0).toISOString(),
    decision: "denied",
    action: "break",
    position: { x: 1, y: 64, z: 1 },
    reason: 'inside protected region "base"',
    matchedRegion: "base",
    confidence: "certain",
  };
  // Inventory satisfies the count, so only the protection gate can fail it.
  const result = await verifier.verify({
    inventory: { items: { oak_log: 5 }, usedSlots: 1, totalSlots: 36 },
    protectionEvents: [denied],
  });
  assert.equal(result.success, false);
  assert.ok(result.reasons.some((r) => /base/.test(r)));
});

// --- integration: abstract house decomposition -----------------------------

test("integration: abstract house goal runs gather/build/verify subgoals", async () => {
  const record = await runAgentGoal({
    goalText: "build a small starter house near spawn",
    config,
    logger,
    skills: builtins,
    persist: false,
  });
  assert.deepEqual(record.plan.subgoals.map((s) => s.type), ["gather", "build", "verify"]);
  assert.equal(record.status, "succeeded");
  assert.ok(record.selectedSkills.includes("build_simple_box_house"));
  assert.ok(record.selectedSkills.includes("verify_basic_house"));
  assert.equal(record.finalResult.subgoalsSucceeded, 3);
});

// --- integration: failed subgoal records a normalized error ----------------

test("integration: a failed subgoal records a normalized error + analysis", async () => {
  const planner = fixedPlanner([
    {
      id: "s1",
      description: "gather oak logs",
      type: "gather",
      successCriteria: { item: "oak_log", count: 5 },
      preferredSkill: "gather_block",
    },
  ]);
  const record = await runAgentGoal({
    goalText: "gather 5 oak logs",
    config,
    logger,
    planner,
    skills: builtins,
    world: new MockWorld(), // empty: nothing to gather
    inventory: {},
    persist: false,
    maxAttempts: 1,
  });
  assert.equal(record.status, "failed");
  const attempt = record.attempts[0];
  assert.equal(attempt?.status, "failed");
  assert.equal(attempt?.error?.code, "BLOCK_NOT_FOUND");
  assert.equal(attempt?.analysis?.category, "unreachable_target");
});

// --- integration: approved skill selected and run --------------------------

test("integration: an approved skill is selected and run", async () => {
  const planner = fixedPlanner([
    {
      id: "s1",
      description: "navigate to the build site",
      type: "navigate",
      successCriteria: { location: { x: 10, y: 64, z: 10 } },
      preferredSkill: "navigate_to",
    },
  ]);
  const record = await runAgentGoal({
    goalText: "go to 10 64 10",
    config,
    logger,
    planner,
    skills: builtins,
    persist: false,
  });
  assert.equal(record.status, "succeeded");
  assert.deepEqual(record.selectedSkills, ["navigate_to"]);
  assert.equal(record.attempts[0]?.skillId, "navigate_to");
});

// --- integration: missing skill -> "skill generation needed" ---------------

test("integration: a subgoal with no matching skill is flagged for generation", async () => {
  const planner = fixedPlanner([
    {
      id: "s1",
      description: "negotiate a trade agreement with the villagers",
      type: "custom",
      successCriteria: {},
      preferredSkill: null,
    },
  ]);
  const record = await runAgentGoal({
    goalText: "negotiate a trade",
    config,
    logger,
    planner,
    skills: builtins,
    persist: false,
  });
  const attempt = record.attempts[0];
  assert.equal(attempt?.status, "skill_generation_needed");
  assert.equal(attempt?.skillGenerationNeeded, true);
  assert.equal(attempt?.skillId, null);
  // generation is off by default, so nothing is added to generatedSkills
  assert.deepEqual(record.generatedSkills, []);
  assert.equal(record.status, "failed");
});

// --- protection regions are honored in a full run --------------------------

test("integration: gathering near a protected base does not break the base", async () => {
  const base: ProtectedRegion = {
    name: "home",
    dimension: "overworld",
    min: { x: 0, y: 60, z: 0 },
    max: { x: 4, y: 80, z: 4 },
  };
  const world = new MockWorld({
    blocks: {
      "1,64,1": "oak_log", // inside the protected base
      "1,65,1": "oak_log",
      "30,64,30": "oak_log", // wild tree outside
      "30,65,30": "oak_log",
      "30,66,30": "oak_log",
      "30,67,30": "oak_leaves",
    },
  });
  const planner = fixedPlanner([
    {
      id: "s1",
      description: "gather oak logs",
      type: "gather",
      successCriteria: { item: "oak_log", count: 16 },
      preferredSkill: "gather_block",
    },
  ]);
  const record = await runAgentGoal({
    goalText: "gather 16 oak logs",
    config,
    logger,
    planner,
    skills: builtins,
    world,
    regionConfig: { regions: [base] },
    searchRadius: 100,
    persist: false,
    maxAttempts: 1,
  });
  // The base logs are still standing.
  assert.ok(record.runId.startsWith("run_"));
  assert.equal(world.blockAt({ x: 1, y: 64, z: 1 })?.name, "oak_log");
  assert.equal(world.blockAt({ x: 1, y: 65, z: 1 })?.name, "oak_log");
});
