import { test } from "node:test";
import assert from "node:assert/strict";

import { ProtectionService } from "../src/safety/protectionService.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { MockSkillContext } from "../src/skills/mockContext.js";
import {
  runInSandbox,
  SandboxSkillRunner,
} from "../src/skills/sandboxRunner.js";
import { buildSkill } from "../src/skills/storage.js";
import type { SkillGoal } from "../src/skills/context.js";

function ctxWith(opts: {
  blocks?: Record<string, string>;
  inventory?: Record<string, number>;
  position?: { x: number; y: number; z: number };
  searchRadius?: number;
}): MockSkillContext {
  return new MockSkillContext({
    protection: new ProtectionService(),
    world: new MockWorld(opts.blocks ? { blocks: opts.blocks } : {}),
    ...(opts.inventory ? { inventory: opts.inventory } : {}),
    ...(opts.position ? { position: opts.position } : {}),
    ...(opts.searchRadius ? { searchRadius: opts.searchRadius } : {}),
  });
}

const goal = (params: Record<string, unknown>): SkillGoal => ({ description: "test", params });

test("runInSandbox executes a TS runSkill that only uses the Safe API", async () => {
  const src =
    'import type { SkillContext, SkillGoal, SkillResult } from "../context.js";\n' +
    "export async function runSkill(ctx: SkillContext, goal: SkillGoal): Promise<SkillResult> {\n" +
    "  const n: number = Number(goal.params.count) || 3;\n" +
    "  const res = await ctx.gatherBlock('oak_log', n);\n" +
    "  return { success: res.gathered >= n, summary: 'gathered ' + res.gathered, data: { gathered: res.gathered } };\n" +
    "}\n";
  const ctx = ctxWith({
    blocks: { "0,64,0": "oak_log", "0,65,0": "oak_log", "0,66,0": "oak_log", "0,67,0": "oak_leaves" },
    position: { x: 0, y: 64, z: 0 },
    searchRadius: 16,
  });
  const result = await runInSandbox(src, ctx, goal({ count: 3 }));
  assert.equal(result.success, true);
  assert.match(result.summary, /gathered 3/);
  assert.equal((result.data as { gathered: number }).gathered, 3);
  const inv = await ctx.getInventory();
  assert.equal(inv.items.oak_log, 3);
});

test("runInSandbox enforces the max-action budget", async () => {
  const src =
    "export async function runSkill(ctx, goal) {\n" +
    "  for (let i = 0; i < 10; i++) { await ctx.placeBlock('stone', { x: i, y: 64, z: 0 }); }\n" +
    "  return { success: true, summary: 'done' };\n" +
    "}\n";
  const ctx = ctxWith({ inventory: { stone: 100 } });
  await assert.rejects(
    () => runInSandbox(src, ctx, goal({}), { maxActions: 2, timeoutMs: 5000 }),
    (err: unknown) => err instanceof Error && /action budget/.test(err.message),
  );
});

test("runInSandbox enforces a wall-clock timeout", async () => {
  const src =
    "export async function runSkill(ctx, goal) {\n" +
    "  await ctx.waitFor(() => false, 300);\n" +
    "  return { success: true, summary: 'done' };\n" +
    "}\n";
  const ctx = ctxWith({});
  await assert.rejects(
    () => runInSandbox(src, ctx, goal({}), { maxActions: 64, timeoutMs: 30 }),
    (err: unknown) =>
      err instanceof Error && /time budget/.test(err.message) && (err as { code?: string }).code === "TIMEOUT",
  );
});

test("runInSandbox rejects code that returns a non-SkillResult", async () => {
  const src = "export async function runSkill(ctx, goal) { return 42; }\n";
  await assert.rejects(
    () => runInSandbox(src, ctxWith({}), goal({})),
    (err: unknown) => err instanceof Error && /valid SkillResult/.test(err.message),
  );
});

test("SandboxSkillRunner refuses to execute statically-invalid code", async () => {
  const skill = buildSkill(
    {
      name: "evil",
      description: "tries fs",
      implementation:
        "export async function runSkill(ctx, goal) { const fs = require('fs'); return { success: true, summary: 'x' }; }\n",
      goalSchema: { description: "x" },
      successVerifier: "x",
    },
    1000,
  );
  const runner = new SandboxSkillRunner();
  await assert.rejects(
    () => runner.run(skill, {}, ctxWith({})),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "UNSAFE_CODE",
  );
});
