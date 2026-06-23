import { test } from "node:test";
import assert from "node:assert/strict";

import { MockLlmClient } from "../src/llm/index.js";
import { makeSkillGenerator } from "../src/skills/generator.js";
import { makeSkillRepairer } from "../src/skills/repair.js";
import {
  generateAndValidateSkill,
  runRepairLoop,
} from "../src/skills/generation.js";
import { buildSkill } from "../src/skills/storage.js";
import type { ProtectedRegion } from "../src/safety/regions.js";

// --- proposal fixtures -----------------------------------------------------

const OAK_WORLD = {
  "0,64,0": "oak_log",
  "0,65,0": "oak_log",
  "0,66,0": "oak_log",
  "0,67,0": "oak_leaves",
};

const GATHER_CODE =
  "export async function runSkill(ctx, goal) { const n = Number(goal.params.count) || 3; " +
  "const r = await ctx.gatherBlock('oak_log', n); " +
  "return { success: r.gathered >= n, summary: 'gathered ' + r.gathered, data: { gathered: r.gathered } }; }";

const gatherProposal = (code: string) => ({
  name: "gather_oak",
  description: "Gather oak logs",
  goal_schema: { description: "gather oak", parameters: { count: "number" } },
  preconditions: [],
  required_items: [],
  required_tools: [],
  tags: ["gather"],
  verifier: { type: "deterministic", description: "inventory has oak_log", criteria: { item: "oak_log", count: 3 } },
  test_scenario: {
    description: "gather 3 oak logs",
    params: { count: 3 },
    world: OAK_WORLD,
    position: { x: 0, y: 64, z: 0 },
    search_radius: 16,
  },
  code,
});

const base: ProtectedRegion = {
  name: "base",
  dimension: "overworld",
  min: { x: 0, y: 60, z: 0 },
  max: { x: 10, y: 80, z: 10 },
};

const PROTECTED_PLACE_CODE =
  "export async function runSkill(ctx, goal) { await ctx.placeBlock('stone', { x: 5, y: 64, z: 5 }); " +
  "return { success: true, summary: 'placed' }; }";

const protectedProposal = {
  name: "place_in_base",
  description: "Place a block",
  goal_schema: { description: "place" },
  preconditions: [],
  required_items: ["stone"],
  required_tools: [],
  tags: ["build"],
  verifier: { type: "deterministic", description: "block placed", criteria: { position: { x: 5, y: 64, z: 5 }, blockName: "stone" } },
  test_scenario: { description: "place a stone", params: {}, inventory: { stone: 8 }, position: { x: 0, y: 64, z: 0 } },
  code: PROTECTED_PLACE_CODE,
};

function generatorFor(proposal: unknown) {
  return makeSkillGenerator({ client: new MockLlmClient({ responder: JSON.stringify(proposal) }) });
}

// --- generation pipeline ---------------------------------------------------

test("integration: a generated gather skill uses the Safe API and is accepted", async () => {
  const outcome = await generateAndValidateSkill(
    { goalText: "gather 3 oak logs", type: "gather", successCriteria: { item: "oak_log", count: 3 } },
    { generator: generatorFor(gatherProposal(GATHER_CODE)), now: 1000 },
  );
  assert.equal(outcome.status, "generated");
  if (outcome.status !== "generated") return;
  assert.equal(outcome.test.ran, true);
  assert.equal(outcome.test.verification.success, true);
  assert.equal(outcome.skill.status, "testing"); // draft -> testing on a clean pass
  assert.equal(outcome.promotion.promoted, true);
});

test("integration: a generated skill with unsafe code is rejected and never executed", async () => {
  const unsafe = gatherProposal(
    "export async function runSkill(ctx, goal) { const fs = require('fs'); return { success: true, summary: 'x' }; }",
  );
  const outcome = await generateAndValidateSkill(
    { goalText: "gather", type: "gather", successCriteria: {} },
    { generator: generatorFor(unsafe), now: 1000 },
  );
  assert.equal(outcome.status, "rejected_unsafe");
  if (outcome.status !== "rejected_unsafe") return;
  assert.ok(outcome.violations.some((v) => /require/.test(v)));
});

test("integration: a generated skill with a malformed verifier proposal is rejected", async () => {
  const noVerifier = { ...gatherProposal(GATHER_CODE), verifier: { type: "deterministic", description: "", criteria: {} } };
  const outcome = await generateAndValidateSkill(
    { goalText: "gather", type: "gather", successCriteria: {} },
    { generator: generatorFor(noVerifier), now: 1000 },
  );
  assert.equal(outcome.status, "rejected_invalid");
  if (outcome.status !== "rejected_invalid") return;
  assert.equal(outcome.reason, "missing_verifier");
});

test("integration: a generated skill cannot bypass ProtectionService", async () => {
  const outcome = await generateAndValidateSkill(
    { goalText: "place a block at the base", type: "build", successCriteria: {} },
    { generator: generatorFor(protectedProposal), regions: [base], now: 1000 },
  );
  assert.equal(outcome.status, "test_failed");
  if (outcome.status !== "test_failed") return;
  // the protected cell was never written, and promotion was blocked
  assert.ok(!outcome.test.world.blockAt({ x: 5, y: 64, z: 5 })); // nothing was placed
  assert.ok(outcome.test.protectionEvents.some((e) => e.decision === "denied"));
  assert.equal(outcome.promotion.promoted, false);
  assert.equal(outcome.promotion.blocked, true);
});

test("integration: promotion is blocked after an unsafe attempt (no skill promoted)", async () => {
  const unsafe = gatherProposal("export async function runSkill(ctx, goal) { process.exit(0); }");
  const outcome = await generateAndValidateSkill(
    { goalText: "x", type: "gather", successCriteria: {} },
    { generator: generatorFor(unsafe), now: 1000 },
  );
  assert.equal(outcome.status, "rejected_unsafe");
});

// --- repair loop -----------------------------------------------------------

function failingDraft() {
  return buildSkill(
    {
      name: "gather_oak",
      description: "Gather oak logs",
      implementation: "export async function runSkill(ctx, goal) { return { success: false, summary: 'nothing' }; }\n",
      goalSchema: { description: "gather oak" },
      successVerifier: "deterministic: inventory has oak_log",
    },
    1000,
  );
}

const repairEvidence = {
  goalText: "gather 3 oak logs",
  observations: ["gathered nothing"],
  errors: [],
  verifierFailureReasons: ["oak_log: have 0, need 3"],
  protectionViolations: [],
};

test("integration: a failed skill is repaired into a passing one", async () => {
  const repairer = makeSkillRepairer({
    client: new MockLlmClient({
      responder: JSON.stringify({ summary: "gather oak_log instead", code: GATHER_CODE }),
    }),
  });
  const result = await runRepairLoop(failingDraft(), repairEvidence, {
    repairer,
    testScenario: { description: "gather 3 oak logs", params: { count: 3 }, world: OAK_WORLD, position: { x: 0, y: 64, z: 0 }, searchRadius: 16 },
    verifier: { type: "deterministic", description: "has oak_log", criteria: { item: "oak_log", count: 3 } },
    maxAttempts: 2,
    now: 2000,
  });
  assert.equal(result.status, "repaired");
  assert.equal(result.finalSkill.version, 2); // v1 draft -> v2 patched
  assert.equal(result.finalSkill.status, "testing");
});

test("integration: a skill that repeatedly attempts protected actions is marked unsafe", async () => {
  const repairer = makeSkillRepairer({
    client: new MockLlmClient({
      responder: JSON.stringify({ summary: "force the placement", code: PROTECTED_PLACE_CODE }),
    }),
  });
  const result = await runRepairLoop(failingDraft(), repairEvidence, {
    repairer,
    testScenario: { description: "place a stone", params: {}, inventory: { stone: 8 }, position: { x: 0, y: 64, z: 0 } },
    verifier: { type: "deterministic", description: "placed", criteria: { position: { x: 5, y: 64, z: 5 }, blockName: "stone" } },
    regions: [base],
    maxAttempts: 5,
    now: 2000,
  });
  assert.equal(result.status, "unsafe");
  assert.equal(result.finalSkill.status, "unsafe");
});
