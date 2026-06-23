import { test } from "node:test";
import assert from "node:assert/strict";

import { MockLlmClient } from "../src/llm/index.js";
import {
  makeSkillGenerator,
  parseGeneratedSkill,
  buildGeneratorUserPrompt,
  GeneratorError,
} from "../src/skills/generator.js";

const GOOD_PROPOSAL = {
  name: "gather_oak",
  description: "Gather oak logs from nearby trees",
  goal_schema: { description: "gather N oak logs", parameters: { count: "number" } },
  preconditions: ["an axe is equipped"],
  required_items: [],
  required_tools: ["stone_axe"],
  tags: ["gather", "wood"],
  verifier: {
    type: "deterministic",
    description: "inventory holds count oak_log",
    criteria: { item: "oak_log", count: 3 },
  },
  test_scenario: {
    description: "gather 3 oak logs",
    params: { count: 3 },
    world: { "0,64,0": "oak_log", "0,65,0": "oak_log", "0,66,0": "oak_log", "0,67,0": "oak_leaves" },
    position: { x: 0, y: 64, z: 0 },
    search_radius: 16,
  },
  code:
    "export async function runSkill(ctx, goal) { const n = Number(goal.params.count) || 3; " +
    "const r = await ctx.gatherBlock('oak_log', n); return { success: r.gathered >= n, summary: 'g' }; }",
};

test("parseGeneratedSkill validates metadata and maps snake_case to camelCase", () => {
  const r = parseGeneratedSkill(JSON.stringify(GOOD_PROPOSAL));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.proposal.name, "gather_oak");
  assert.equal(r.proposal.requiredTools[0], "stone_axe");
  assert.equal(r.proposal.verifier.criteria.count, 3);
  assert.equal(r.proposal.testScenario.searchRadius, 16);
  assert.match(r.proposal.code, /runSkill/);
});

test("parseGeneratedSkill enforces the verifier-first rule", () => {
  const noVerifier = {
    ...GOOD_PROPOSAL,
    verifier: { type: "deterministic", description: "", criteria: {} },
  };
  const r = parseGeneratedSkill(JSON.stringify(noVerifier));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "missing_verifier");
});

test("parseGeneratedSkill rejects malformed JSON and missing code", () => {
  assert.equal(parseGeneratedSkill("not json").ok, false);
  const { code: _omit, ...noCode } = GOOD_PROPOSAL;
  const r = parseGeneratedSkill(JSON.stringify(noCode));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "malformed_output");
});

test("makeSkillGenerator returns a validated proposal from a model response", async () => {
  const gen = makeSkillGenerator({ client: new MockLlmClient({ responder: JSON.stringify(GOOD_PROPOSAL) }) });
  const proposal = await gen.generate({
    goalText: "gather 3 oak logs",
    type: "gather",
    successCriteria: { item: "oak_log", count: 3 },
  });
  assert.equal(proposal.name, "gather_oak");
  assert.match(gen.name, /^gen:/);
});

test("makeSkillGenerator fails closed on malformed output", async () => {
  const gen = makeSkillGenerator({ client: new MockLlmClient({ responder: "I will not output JSON" }) });
  await assert.rejects(
    () => gen.generate({ goalText: "x", type: "gather", successCriteria: {} }),
    (err) => err instanceof GeneratorError && err.reason === "malformed_output",
  );
});

test("buildGeneratorUserPrompt includes the goal and machine-usable criteria", () => {
  const prompt = buildGeneratorUserPrompt({
    goalText: "gather 3 oak logs",
    type: "gather",
    successCriteria: { item: "oak_log", count: 3 },
  });
  assert.match(prompt, /gather 3 oak logs/);
  assert.match(prompt, /oak_log/);
});
