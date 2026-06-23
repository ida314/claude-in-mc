import { test } from "node:test";
import assert from "node:assert/strict";

import { MockLlmClient } from "../src/llm/index.js";
import { buildSkill } from "../src/skills/storage.js";
import {
  buildRepairPrompt,
  parseRepairedSkill,
  applyRepair,
  makeSkillRepairer,
  RepairError,
} from "../src/skills/repair.js";
import type { NormalizedError } from "../src/skills/errors.js";
import type { ProtectionEvent } from "../src/safety/protectionService.js";

function draft() {
  return buildSkill(
    {
      name: "gather_oak",
      description: "Gather oak logs",
      implementation: "export async function runSkill(ctx, goal) { return { success: false, summary: 'x' }; }\n",
      goalSchema: { description: "gather" },
      successVerifier: "deterministic: inventory has oak_log",
    },
    1000,
  );
}

const error: NormalizedError = {
  code: "BLOCK_NOT_FOUND",
  message: "no oak_log found within 16 blocks",
  repairHint: "increase the search radius",
};

const violation: ProtectionEvent = {
  timestamp: new Date(0).toISOString(),
  decision: "denied",
  action: "break",
  position: { x: 5, y: 64, z: 5 },
  reason: 'inside protected region "base"',
  matchedRegion: "base",
  confidence: "certain",
};

test("buildRepairPrompt includes code, errors, verifier reasons, and protection violations", () => {
  const [system, user] = buildRepairPrompt({
    skill: draft(),
    goalText: "gather 3 oak logs",
    observations: ["tried to gather, found nothing"],
    errors: [error],
    verifierFailureReasons: ["oak_log: have 0, need 3"],
    protectionViolations: [violation],
  });
  assert.match(system!.content, /Safe Skill API/);
  assert.match(user!.content, /gather 3 oak logs/);
  assert.match(user!.content, /BLOCK_NOT_FOUND/);
  assert.match(user!.content, /have 0, need 3/);
  assert.match(user!.content, /region base/);
  assert.match(user!.content, /runSkill/); // current implementation is shown
});

test("applyRepair increments the version and keeps the Safe API boundary", () => {
  const skill = draft();
  const patched = applyRepair(
    skill,
    { summary: "fixed", code: "export async function runSkill(ctx, goal) { return { success: true, summary: 'ok' }; }\n" },
    2000,
  );
  assert.equal(patched.version, skill.version + 1);
  assert.equal(patched.updatedAt, 2000);
  assert.match(patched.implementation, /success: true/);
});

test("applyRepair drops an approved skill back to testing (must re-prove itself)", () => {
  const approved = { ...draft(), status: "approved" as const };
  const patched = applyRepair(approved, { summary: "s", code: "export async function runSkill(ctx, goal) {}\n" });
  assert.equal(patched.status, "testing");
});

test("parseRepairedSkill accepts a patch and rejects malformed/empty output", () => {
  const good = parseRepairedSkill(JSON.stringify({ summary: "s", code: "export async function runSkill(){}" }));
  assert.ok(good);
  assert.equal(parseRepairedSkill("not json"), null);
  assert.equal(parseRepairedSkill(JSON.stringify({ summary: "s" })), null); // no code
  assert.equal(parseRepairedSkill(JSON.stringify({ summary: "s", code: "  " })), null); // empty code
});

test("makeSkillRepairer returns a patch and fails closed on malformed output", async () => {
  const ok = makeSkillRepairer({
    client: new MockLlmClient({ responder: JSON.stringify({ summary: "s", code: "export async function runSkill(){}" }) }),
  });
  const patch = await ok.repair({
    skill: draft(),
    goalText: "g",
    observations: [],
    errors: [],
    verifierFailureReasons: [],
    protectionViolations: [],
  });
  assert.match(patch.code, /runSkill/);

  const bad = makeSkillRepairer({ client: new MockLlmClient({ responder: "nope" }) });
  await assert.rejects(
    () =>
      bad.repair({
        skill: draft(),
        goalText: "g",
        observations: [],
        errors: [],
        verifierFailureReasons: [],
        protectionViolations: [],
      }),
    (err) => err instanceof RepairError && err.reason === "malformed_output",
  );
});
