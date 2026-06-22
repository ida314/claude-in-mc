import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AgentRunSchema,
  NormalizedErrorSchema,
  SkillMetadataSchema,
} from "../src/schemas.js";
import type { AgentRun, SkillMetadata } from "../src/types/index.js";

const validSkill: SkillMetadata = {
  id: "skill_abc",
  name: "gather_oak_logs",
  description: "Gather a target number of oak logs.",
  status: "promoted",
  version: 1,
  tags: ["gather", "wood"],
  dependencies: [],
  sourcePath: "skill_abc/skill.ts",
  verifierPath: "skill_abc/verify.ts",
  createdAt: 1,
  updatedAt: 2,
  stats: { attempts: 5, successes: 4 },
};

test("SkillMetadataSchema accepts a valid skill", () => {
  assert.doesNotThrow(() => SkillMetadataSchema.parse(validSkill));
});

test("SkillMetadataSchema rejects an unknown status", () => {
  assert.throws(() =>
    SkillMetadataSchema.parse({ ...validSkill, status: "wat" }),
  );
});

test("NormalizedErrorSchema enforces the category enum", () => {
  assert.doesNotThrow(() =>
    NormalizedErrorSchema.parse({
      category: "missing_resource",
      message: "no oak nearby",
      retryable: true,
    }),
  );
  assert.throws(() =>
    NormalizedErrorSchema.parse({
      category: "nope",
      message: "x",
      retryable: false,
    }),
  );
});

test("AgentRunSchema validates a minimal run", () => {
  const run: AgentRun = {
    id: "run_1",
    goal: { id: "goal_1", text: "gather 16 oak logs", kind: "concrete", createdAt: 1 },
    status: "succeeded",
    startedAt: 1,
    results: [],
    liveExecution: false,
    events: [],
  };
  assert.doesNotThrow(() => AgentRunSchema.parse(run));
});
