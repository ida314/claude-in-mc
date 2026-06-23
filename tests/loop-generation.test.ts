import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config/index.js";
import { createLogger } from "../src/logger/index.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { MockLlmClient } from "../src/llm/index.js";
import { makeSkillGenerator } from "../src/skills/generator.js";
import { runAgentGoal } from "../src/agent/loop.js";
import type { Plan, Planner, PlanSubgoal } from "../src/planner/index.js";

const logger = createLogger({ console: false });

function fixedPlanner(subgoals: PlanSubgoal[]): Planner {
  const plan: Plan = {
    goal: "test",
    assumptions: [],
    subgoals,
    verificationStrategy: { type: "deterministic", criteria: {} },
  };
  return { name: "fixed", plan: () => Promise.resolve(plan) };
}

const GATHER_PROPOSAL = {
  name: "gen_gather_oak",
  description: "Gather oak logs",
  goal_schema: { description: "gather oak", parameters: { count: "number" } },
  preconditions: [],
  required_items: [],
  required_tools: [],
  tags: ["gather"],
  verifier: { type: "deterministic", description: "has oak_log", criteria: { item: "oak_log", count: 3 } },
  test_scenario: {
    description: "gather 3 oak logs",
    params: { count: 3 },
    world: { "0,64,0": "oak_log", "0,65,0": "oak_log", "0,66,0": "oak_log", "0,67,0": "oak_leaves" },
    position: { x: 0, y: 64, z: 0 },
    search_radius: 16,
  },
  code:
    "export async function runSkill(ctx, goal) { const n = Number(goal.params.count) || 3; " +
    "const r = await ctx.gatherBlock('oak_log', n); " +
    "return { success: r.gathered >= n, summary: 'gathered ' + r.gathered, data: { gathered: r.gathered } }; }",
};

test("integration: ENABLE_SKILL_GENERATION generates, sandbox-runs, and records a new skill", async () => {
  const config = loadConfig({ ENABLE_SKILL_GENERATION: "true" });
  const generator = makeSkillGenerator({
    client: new MockLlmClient({ responder: JSON.stringify(GATHER_PROPOSAL) }),
  });
  const planner = fixedPlanner([
    {
      id: "s1",
      description: "gather oak logs from nearby trees",
      type: "gather",
      successCriteria: { item: "oak_log", count: 3 },
      preferredSkill: null,
    },
  ]);
  const world = new MockWorld({
    blocks: { "0,64,0": "oak_log", "0,65,0": "oak_log", "0,66,0": "oak_log", "0,67,0": "oak_leaves" },
  });

  const record = await runAgentGoal({
    goalText: "gather 3 oak logs",
    config,
    logger,
    planner,
    skillGenerator: generator,
    skills: [], // empty library forces the no-match -> generate path
    world,
    searchRadius: 16,
    persist: false,
  });

  assert.equal(record.status, "succeeded");
  // the skill id is slugified from the proposal name "gen_gather_oak"
  assert.ok(record.generatedSkills.includes("gen-gather-oak"));
  assert.equal(record.selectedSkills.includes("gen-gather-oak"), true);
  assert.equal(record.attempts[0]?.status, "succeeded");
});

test("integration: with generation enabled but no generator supplied, the need is flagged", async () => {
  const config = loadConfig({ ENABLE_SKILL_GENERATION: "true" });
  const planner = fixedPlanner([
    { id: "s1", description: "negotiate a treaty", type: "custom", successCriteria: {}, preferredSkill: null },
  ]);
  const record = await runAgentGoal({
    goalText: "negotiate",
    config,
    logger,
    planner,
    skills: [],
    persist: false,
  });
  assert.equal(record.attempts[0]?.status, "skill_generation_needed");
  assert.deepEqual(record.generatedSkills, []);
});
