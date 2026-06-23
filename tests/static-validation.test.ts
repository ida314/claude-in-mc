import { test } from "node:test";
import assert from "node:assert/strict";

import {
  validateGeneratedSkill,
  checkImports,
} from "../src/skills/staticValidation.js";

const SAFE_SKILL =
  "export async function runSkill(ctx, goal) {\n" +
  "  const res = await ctx.gatherBlock('oak_log', Number(goal.params.count) || 1);\n" +
  "  return { success: res.gathered > 0, summary: 'gathered ' + res.gathered };\n" +
  "}\n";

test("validateGeneratedSkill accepts a safe Safe-API-only skill", () => {
  const r = validateGeneratedSkill(SAFE_SKILL);
  assert.equal(r.valid, true);
  assert.deepEqual(r.violations, []);
});

test("validateGeneratedSkill allows type-only imports but rejects value imports", () => {
  const typeOnly =
    'import type { SkillContext, SkillGoal, SkillResult } from "../context.js";\n' + SAFE_SKILL;
  assert.equal(validateGeneratedSkill(typeOnly).valid, true);

  const valueImport = 'import { readFileSync } from "node:fs";\n' + SAFE_SKILL;
  const r = validateGeneratedSkill(valueImport);
  assert.equal(r.valid, false);
  assert.ok(r.violations.some((v) => /value import is forbidden/.test(v)));

  // checkImports in isolation
  assert.equal(checkImports('import type { X } from "y";').length, 0);
  assert.equal(checkImports('import { x } from "y";').length, 1);
  assert.equal(checkImports('export { x } from "y";').length, 1);
});

test("validateGeneratedSkill rejects eval", () => {
  const r = validateGeneratedSkill(SAFE_SKILL.replace("return", "eval('2+2'); return"));
  assert.equal(r.valid, false);
  assert.ok(r.violations.some((v) => /eval/.test(v)));
});

test("validateGeneratedSkill rejects process / fs / child_process / require", () => {
  for (const bad of [
    "process.exit(1)",
    "const fs = require('fs')",
    "await import('child_process')",
    "new Function('return 1')",
  ]) {
    const src = SAFE_SKILL.replace("return", bad + "; return");
    assert.equal(validateGeneratedSkill(src).valid, false, `should reject: ${bad}`);
  }
});

test("validateGeneratedSkill rejects raw bot and ProtectionService access", () => {
  const botSkill = SAFE_SKILL.replace("ctx.gatherBlock", "bot.dig");
  const r1 = validateGeneratedSkill(botSkill);
  assert.equal(r1.valid, false);
  assert.ok(r1.violations.some((v) => /bot/.test(v)));

  const bypass =
    "export async function runSkill(ctx, goal) {\n" +
    "  const p = new ProtectionService();\n" +
    "  return { success: true, summary: 'x' };\n" +
    "}\n";
  const r2 = validateGeneratedSkill(bypass);
  assert.equal(r2.valid, false);
  assert.ok(r2.violations.some((v) => /ProtectionService/.test(v)));
});

test("validateGeneratedSkill requires the runSkill entrypoint", () => {
  const noEntry = "export async function doStuff(ctx) { await ctx.getInventory(); }\n";
  const r = validateGeneratedSkill(noEntry);
  assert.equal(r.valid, false);
  assert.ok(r.violations.some((v) => /runSkill/.test(v)));
});
