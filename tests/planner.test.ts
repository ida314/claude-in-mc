import { test } from "node:test";
import assert from "node:assert/strict";

import { MockLlmClient } from "../src/llm/index.js";
import {
  parsePlan,
  extractJsonObject,
  makeLlmPlanner,
  makeMockPlanner,
  planFor,
  PlannerError,
} from "../src/planner/index.js";
import { canonicalItem } from "../src/planner/mockPlanner.js";

const GOOD_PLAN_JSON = JSON.stringify({
  goal: "gather 16 oak logs",
  assumptions: ["trees are nearby"],
  subgoals: [
    {
      id: "s1",
      description: "Gather 16 oak logs",
      type: "gather",
      success_criteria: { item: "oak_log", count: 16 },
      preferred_skill: "gather_block",
    },
    {
      id: "s2",
      description: "Verify the inventory",
      type: "verify",
      success_criteria: { item: "oak_log", count: 16 },
      preferred_skill: null,
    },
  ],
  verification_strategy: { type: "deterministic", criteria: { item: "oak_log", count: 16 } },
});

// --- parsing ---------------------------------------------------------------

test("parsePlan accepts a valid plan and maps snake_case to camelCase", () => {
  const plan = parsePlan(GOOD_PLAN_JSON);
  assert.ok(plan);
  assert.equal(plan.goal, "gather 16 oak logs");
  assert.equal(plan.subgoals.length, 2);
  assert.equal(plan.subgoals[0]?.successCriteria.count, 16);
  assert.equal(plan.subgoals[0]?.preferredSkill, "gather_block");
  assert.equal(plan.subgoals[1]?.preferredSkill, null);
  assert.equal(plan.verificationStrategy.type, "deterministic");
});

test("parsePlan extracts JSON embedded in prose / code fences", () => {
  const wrapped = "Sure! Here is the plan:\n```json\n" + GOOD_PLAN_JSON + "\n```\nHope that helps.";
  const plan = parsePlan(wrapped);
  assert.ok(plan);
  assert.equal(plan.subgoals.length, 2);
});

test("parsePlan fails closed on malformed output", () => {
  assert.equal(parsePlan("not json at all"), null);
  assert.equal(parsePlan("{ not: valid json }"), null);
  // missing required fields
  assert.equal(parsePlan(JSON.stringify({ goal: "x" })), null);
  // bad subgoal type
  assert.equal(
    parsePlan(
      JSON.stringify({
        goal: "x",
        subgoals: [{ id: "s1", description: "d", type: "teleport", success_criteria: {}, preferred_skill: null }],
        verification_strategy: { type: "deterministic", criteria: {} },
      }),
    ),
    null,
  );
  // empty subgoals
  assert.equal(
    parsePlan(
      JSON.stringify({ goal: "x", subgoals: [], verification_strategy: { type: "deterministic", criteria: {} } }),
    ),
    null,
  );
});

test("extractJsonObject finds the first balanced object", () => {
  assert.equal(extractJsonObject('prefix {"a": {"b": 1}} suffix'), '{"a": {"b": 1}}');
  assert.equal(extractJsonObject("no json here"), null);
  assert.equal(extractJsonObject('{"s": "a } not closing"}'), '{"s": "a } not closing"}');
});

// --- LLM planner -----------------------------------------------------------

test("LLM planner returns a validated plan from a well-formed response", async () => {
  const planner = makeLlmPlanner({ client: new MockLlmClient({ responder: GOOD_PLAN_JSON }) });
  const plan = await planner.plan({ goalText: "gather 16 oak logs", goalKind: "concrete" });
  assert.equal(plan.subgoals.length, 2);
  assert.match(planner.name, /^llm:/);
});

test("LLM planner fails closed on malformed model output", async () => {
  const planner = makeLlmPlanner({ client: new MockLlmClient({ responder: "I refuse to output JSON." }) });
  await assert.rejects(
    () => planner.plan({ goalText: "gather 16 oak logs", goalKind: "concrete" }),
    (err) => err instanceof PlannerError && err.reason === "malformed_output",
  );
});

// --- mock planner ----------------------------------------------------------

test("mock planner decomposes a concrete gather goal into gather + verify", async () => {
  const planner = makeMockPlanner();
  const plan = await planner.plan({
    goalText: "gather 16 oak logs",
    goalKind: "concrete",
    target: { item: "oak_logs", quantity: 16 },
  });
  const types = plan.subgoals.map((s) => s.type);
  assert.deepEqual(types, ["gather", "verify"]);
  assert.equal(plan.subgoals[0]?.preferredSkill, "gather_block");
  // pluralized item is canonicalized to the real block id
  assert.equal(plan.subgoals[0]?.successCriteria.item, "oak_log");
  assert.equal(plan.verificationStrategy.type, "deterministic");
});

test("mock planner decomposes an abstract house goal into gather/build/verify", () => {
  const plan = planFor({ goalText: "build a small starter house near spawn", goalKind: "fuzzy" });
  const types = plan.subgoals.map((s) => s.type);
  assert.deepEqual(types, ["gather", "build", "verify"]);
  assert.equal(plan.subgoals[1]?.preferredSkill, "build_simple_box_house");
  assert.ok(plan.subgoals[1]?.successCriteria.bounds);
  assert.equal(plan.verificationStrategy.type, "hybrid");
});

test("canonicalItem de-pluralizes only where appropriate", () => {
  assert.equal(canonicalItem("oak_logs"), "oak_log");
  assert.equal(canonicalItem("stones"), "stone");
  assert.equal(canonicalItem("torches"), "torch");
  assert.equal(canonicalItem("oak_planks"), "oak_planks"); // already-plural block id
  assert.equal(canonicalItem("glass"), "glass"); // -ss is not a plural
});
