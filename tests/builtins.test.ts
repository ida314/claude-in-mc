import { test } from "node:test";
import assert from "node:assert/strict";

import type { Bounds } from "../src/types/index.js";
import type { ProtectionEvent } from "../src/safety/protectionService.js";
import { ProtectionService } from "../src/safety/protectionService.js";
import type { ProtectedRegion } from "../src/safety/regions.js";
import { SkillArtifactSchema } from "../src/skills/schema.js";
import { scanForUnsafeCode } from "../src/skills/sandbox.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { MockSkillContext } from "../src/skills/mockContext.js";
import {
  BUILTIN_SKILLS,
  BUILTIN_SELF_TESTS,
  builtinById,
} from "../src/skills/builtins/index.js";
import {
  gatherBlockSkill,
  buildSimpleBoxHouseSkill,
} from "../src/skills/builtins/implementations.js";
import {
  verifyBasicHouse,
  verifyNoProtectionViolations,
  combineVerifiers,
  makeFuzzyVerifier,
  makeMockJudge,
  EXAMPLE_GOOD_VERDICT,
  STARTER_HOUSE_RUBRIC,
} from "../src/verify/index.js";

const REQUIRED_BUILTINS = [
  "gather_block",
  "craft_item",
  "navigate_to",
  "place_block_line",
  "build_simple_box_house",
  "verify_inventory_count",
  "verify_basic_house",
];

// --- built-in metadata + shape --------------------------------------------

test("all required built-in skills exist, are approved, and validate", () => {
  for (const id of REQUIRED_BUILTINS) {
    const skill = builtinById(id);
    assert.ok(skill, `missing built-in: ${id}`);
    assert.equal(skill.status, "approved");
    assert.equal(skill.version, 1);
    // Full artifact (metadata + implementation) is schema-valid.
    assert.doesNotThrow(() => SkillArtifactSchema.parse(skill));
  }
  assert.equal(BUILTIN_SKILLS.length, REQUIRED_BUILTINS.length);
});

test("built-in skills only use the Safe Skill API shape", () => {
  for (const skill of BUILTIN_SKILLS) {
    const scan = scanForUnsafeCode(skill.implementation);
    assert.equal(scan.safe, true, `${skill.id} uses forbidden APIs: ${scan.violations.join(", ")}`);
    // They are default-exported skill entries that talk to `ctx`.
    assert.match(skill.implementation, /export default/);
    assert.match(skill.implementation, /\bctx\b/);
  }
});

test("every built-in has a registered self-test that passes and is promotable", async () => {
  for (const id of REQUIRED_BUILTINS) {
    const run = BUILTIN_SELF_TESTS[id];
    assert.ok(run, `no self-test for ${id}`);
    const result = await run();
    assert.equal(result.verification.success, true, `${id} verifier failed`);
    assert.equal(result.promotion.markedUnsafe, false);
    assert.equal(result.promotion.promoted, true, `${id} not promotable`);
  }
});

// --- mocked integration: gather resource flow -----------------------------

test("integration: gather resource flow harvests wild trees", async () => {
  const events: ProtectionEvent[] = [];
  const world = new MockWorld({
    blocks: {
      "50,64,50": "oak_log",
      "50,65,50": "oak_log",
      "50,66,50": "oak_log",
      "50,67,50": "oak_leaves",
    },
  });
  const ctx = new MockSkillContext({
    protection: new ProtectionService({ recordEvent: (e) => events.push(e) }),
    world,
    position: { x: 50, y: 64, z: 50 },
    searchRadius: 50,
  });
  const out = (await gatherBlockSkill(ctx, { blockName: "oak_log", count: 3 })) as {
    gathered: number;
  };
  assert.equal(out.gathered, 3);
  const inv = await ctx.getInventory();
  assert.equal(inv.items.oak_log, 3);
  assert.equal(events.length, 0); // nothing protected was touched
});

// --- mocked integration: abstract house verification ----------------------

test("integration: abstract house verification (deterministic + fuzzy)", async () => {
  const events: ProtectionEvent[] = [];
  const ctx = new MockSkillContext({
    protection: new ProtectionService({ recordEvent: (e) => events.push(e) }),
    world: new MockWorld(),
  });
  const built = (await buildSimpleBoxHouseSkill(ctx, {
    origin: { x: 0, y: 64, z: 0 },
    width: 5,
    depth: 5,
    height: 3,
  })) as { bounds: Bounds };

  const scan = await ctx.scanArea(built.bounds);
  const verifier = makeFuzzyVerifier({
    judge: makeMockJudge(EXAMPLE_GOOD_VERDICT),
    rubric: STARTER_HOUSE_RUBRIC,
    deterministic: combineVerifiers("house+safety", [
      verifyBasicHouse(built.bounds),
      verifyNoProtectionViolations(),
    ]),
  });
  const verdict = await verifier.verify({
    world: ctx.world,
    scan,
    protectionEvents: events,
  });
  assert.equal(verdict.success, true);
  assert.ok(verdict.usedLlm);
  assert.ok(verdict.score > 0.7);
});

// --- mocked integration: gather near a base of oak logs -------------------

test("integration: gather 16 oak logs near an oak-log base does not break the base", async () => {
  const events: ProtectionEvent[] = [];
  const base: ProtectedRegion = {
    name: "home",
    dimension: "overworld",
    min: { x: 0, y: 60, z: 0 },
    max: { x: 4, y: 80, z: 4 },
  };
  const world = new MockWorld({
    blocks: {
      // the base — a cabin wall built of oak logs (inside the protected region)
      "1,64,1": "oak_log",
      "1,65,1": "oak_log",
      "2,64,1": "oak_log",
      // a wild tree well outside the base
      "50,64,50": "oak_log",
      "50,65,50": "oak_log",
      "50,66,50": "oak_log",
      "50,67,50": "oak_leaves",
    },
  });
  const ctx = new MockSkillContext({
    protection: new ProtectionService({ regions: [base], recordEvent: (e) => events.push(e) }),
    world,
    position: { x: 25, y: 64, z: 25 },
    searchRadius: 100,
  });

  const out = (await gatherBlockSkill(ctx, { blockName: "oak_log", count: 16 })) as {
    gathered: number;
  };

  // Only the 3 wild logs are harvestable; the base is untouched.
  assert.equal(out.gathered, 3);
  assert.equal(world.blockAt({ x: 1, y: 64, z: 1 })?.name, "oak_log");
  assert.equal(world.blockAt({ x: 1, y: 65, z: 1 })?.name, "oak_log");
  assert.equal(world.blockAt({ x: 2, y: 64, z: 1 })?.name, "oak_log");
});

// --- mocked integration: clear area skips protected structures ------------

test("integration: clearArea skips protected structures and reports skipped blocks", async () => {
  const events: ProtectionEvent[] = [];
  const vault: ProtectedRegion = {
    name: "vault",
    dimension: "overworld",
    min: { x: 8, y: 64, z: 8 },
    max: { x: 9, y: 66, z: 9 },
  };
  const world = new MockWorld({
    blocks: {
      // clearable terrain
      "0,64,0": "stone",
      "1,64,0": "dirt",
      "2,64,0": "stone",
      // a protected block type out in the open (a chest)
      "3,64,0": "chest",
      // a block sitting inside the protected vault region
      "8,64,8": "stone",
    },
  });
  const ctx = new MockSkillContext({
    protection: new ProtectionService({ regions: [vault], recordEvent: (e) => events.push(e) }),
    world,
  });

  const result = await ctx.clearArea({ min: { x: 0, y: 64, z: 0 }, max: { x: 10, y: 66, z: 10 } });

  // stone+dirt+stone cleared; chest (protected type) and vault stone skipped.
  assert.equal(result.cleared.length, 3);
  assert.equal(result.skipped.length, 2);
  assert.equal(world.blockAt({ x: 0, y: 64, z: 0 }), null);
  assert.equal(world.blockAt({ x: 3, y: 64, z: 0 })?.name, "chest");
  assert.equal(world.blockAt({ x: 8, y: 64, z: 8 })?.name, "stone");
  assert.ok(result.skipped.some((s) => s.blockName === "chest"));
  assert.ok(result.skipped.some((s) => /vault/.test(s.reason)));
  // every skip was recorded as a denied protection event
  assert.ok(events.filter((e) => e.decision === "denied").length >= 2);
});
