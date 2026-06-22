import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ProtectionService,
  type ActionContext,
  type BlockRef,
  type BreakDecision,
  type PlaceDecision,
} from "../src/safety/protectionService.js";
import type { ProtectedRegion } from "../src/safety/regions.js";
import {
  SkillStorage,
  buildSkill,
  slugify,
} from "../src/skills/storage.js";
import { SkillArtifactMetaSchema } from "../src/skills/schema.js";
import type { NewSkillInput } from "../src/skills/types.js";
import {
  ActionError,
  ProtectionViolationError,
  normalizeError,
  repairHintFor,
} from "../src/skills/errors.js";
import { scanForUnsafeCode } from "../src/skills/sandbox.js";
import {
  appendObservation,
  observationsPath,
  type StructuredObservation,
} from "../src/skills/observations.js";
import { readJsonl } from "../src/storage/jsonl.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { MockSkillContext } from "../src/skills/mockContext.js";
import type { ProtectionEvent } from "../src/safety/protectionService.js";

// --- fixtures --------------------------------------------------------------

/** A small protected region for the world tests: x,z in [0..10]. */
const vault: ProtectedRegion = {
  name: "vault",
  dimension: "overworld",
  min: { x: 0, y: 0, z: 0 },
  max: { x: 10, y: 128, z: 10 },
};

function tmpStorage(): { storage: SkillStorage; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "cimc-skills-"));
  return { storage: new SkillStorage(dir), dir };
}

const sampleInput: NewSkillInput = {
  name: "Gather Oak Logs",
  description: "Harvest oak logs from naturally generated trees.",
  goalSchema: {
    description: "Gather N oak logs",
    parameters: { count: "number" },
  },
  implementation:
    "export default async function (ctx, params) {\n" +
    "  await ctx.gatherBlock('oak_log', Number(params.count) || 1);\n" +
    "}\n",
  successVerifier: "inventory contains >= count oak_log",
  preconditions: ["a stone or better axe is equipped"],
  requiredItems: [],
  requiredTools: ["stone_axe"],
  tags: ["gather", "wood"],
};

// --- 1. skill metadata validation -----------------------------------------

test("buildSkill produces a schema-valid artifact with defaults", () => {
  const skill = buildSkill(sampleInput, 1000);
  assert.equal(skill.id, "gather-oak-logs");
  assert.equal(skill.version, 1);
  assert.equal(skill.status, "draft");
  assert.deepEqual(skill.failureHistory, []);
  assert.equal(skill.embedding.vector, null);
  assert.ok(skill.embedding.text?.includes("Gather Oak Logs"));
  // metadata (sans implementation) validates
  const { implementation, ...meta } = skill;
  assert.ok(implementation.length > 0);
  assert.doesNotThrow(() => SkillArtifactMetaSchema.parse(meta));
});

test("skill metadata validation rejects an invalid status", () => {
  const skill = buildSkill(sampleInput, 1000);
  const { implementation: _impl, ...meta } = skill;
  const bad = { ...meta, status: "published" };
  assert.throws(() => SkillArtifactMetaSchema.parse(bad));
});

test("slugify produces filesystem-safe ids", () => {
  assert.equal(slugify("Build a Starter House!"), "build-a-starter-house");
  assert.equal(slugify("  "), "skill");
});

// --- 2. skill save / load / list / show -----------------------------------

test("SkillStorage saves, loads, lists, and versions skills", () => {
  const { storage, dir } = tmpStorage();
  try {
    const skill = buildSkill(sampleInput, 1000);
    storage.save(skill);

    assert.equal(storage.exists(skill.id), true);

    const loaded = storage.load(skill.id);
    assert.ok(loaded);
    assert.equal(loaded.name, "Gather Oak Logs");
    assert.equal(loaded.implementation, skill.implementation);

    const meta = storage.loadMeta(skill.id);
    assert.ok(meta && !("implementation" in meta));

    const list = storage.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, skill.id);

    // Save a second version and confirm history is preserved.
    const v2 = { ...loaded, version: 2, description: "v2 desc", updatedAt: 2000 };
    storage.save(v2);
    assert.deepEqual(storage.listVersions(skill.id), [1, 2]);
    assert.equal(storage.loadVersion(skill.id, 1)!.description, skill.description);
    assert.equal(storage.loadVersion(skill.id, 2)!.description, "v2 desc");
    assert.equal(storage.load(skill.id)!.description, "v2 desc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SkillStorage.recordFailure appends to history", () => {
  const { storage, dir } = tmpStorage();
  try {
    const skill = buildSkill(sampleInput, 1000);
    storage.save(skill);
    const updated = storage.recordFailure(skill.id, {
      timestamp: 1500,
      code: "TOOL_MISSING",
      message: "no axe",
      version: 1,
    });
    assert.ok(updated);
    assert.equal(updated.failureHistory.length, 1);
    assert.equal(storage.load(skill.id)!.failureHistory[0]!.code, "TOOL_MISSING");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 3. observation logging -----------------------------------------------

test("appendObservation persists structured observations to JSONL", () => {
  const runId = `test_obs_${Math.random().toString(36).slice(2)}`;
  const file = observationsPath(runId);
  try {
    const obs: StructuredObservation = {
      timestamp: 1000,
      position: { x: 1, y: 64, z: 2 },
      dimension: "overworld",
      health: 20,
      hunger: 18,
      lastAction: "gatherBlock oak_log x4",
      result: "gathered 4",
    };
    appendObservation(runId, obs);
    const rows = readJsonl<StructuredObservation & { runId: string }>(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.runId, runId);
    assert.equal(rows[0]!.lastAction, "gatherBlock oak_log x4");
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test("MockSkillContext emits an observation after each action", async () => {
  const observed: StructuredObservation[] = [];
  const world = new MockWorld({ blocks: { "0,64,0": "stone" } });
  const ctx = new MockSkillContext({
    protection: new ProtectionService(),
    world,
    observationSink: (o) => observed.push(o),
    clock: () => 4242,
  });
  await ctx.navigateTo({ x: 3, y: 64, z: 0 });
  assert.equal(observed.length, 1);
  assert.equal(observed[0]!.lastAction, "navigateTo");
  assert.equal(observed[0]!.timestamp, 4242);
  assert.deepEqual(observed[0]!.position, { x: 3, y: 64, z: 0 });
  assert.ok(observed[0]!.inventory);
});

// --- 4. normalized error conversion ---------------------------------------

test("normalizeError preserves typed ActionError codes", () => {
  const err = normalizeError(new ActionError("TOOL_MISSING", "need an axe"));
  assert.equal(err.code, "TOOL_MISSING");
  assert.equal(err.message, "need an axe");
  assert.equal(err.repairHint, repairHintFor("TOOL_MISSING"));
  assert.ok(err.stack);
});

test("normalizeError infers codes from plain Error messages", () => {
  assert.equal(normalizeError(new Error("Request timed out")).code, "TIMEOUT");
  assert.equal(normalizeError(new Error("no path to the goal")).code, "PATHFINDING_FAILED");
  assert.equal(normalizeError(new Error("unknown recipe for widget")).code, "RECIPE_MISSING");
  assert.equal(normalizeError(new Error("inventory is full")).code, "INVENTORY_FULL");
  assert.equal(normalizeError(new Error("kaboom")).code, "RUNTIME_EXCEPTION");
});

test("normalizeError handles non-Error throws and protection errors", () => {
  assert.equal(normalizeError("totally weird").code, "UNKNOWN");
  const pe = normalizeError(
    new ProtectionViolationError("PROTECTED_REGION_VIOLATION", "inside protected region vault", {
      position: { x: 1, y: 1, z: 1 },
    }),
  );
  assert.equal(pe.code, "PROTECTED_REGION_VIOLATION");
  assert.deepEqual(pe.worldState?.position, { x: 1, y: 1, z: 1 });
});

// --- unsafe-code screen ----------------------------------------------------

test("scanForUnsafeCode accepts safe skills and rejects forbidden APIs", () => {
  assert.equal(scanForUnsafeCode("await ctx.gatherBlock('oak_log', 4);").safe, true);

  const fs = scanForUnsafeCode("const fs = require('fs'); fs.readFileSync('/etc/passwd');");
  assert.equal(fs.safe, false);
  assert.ok(fs.violations.some((v) => /require/.test(v)));

  assert.equal(scanForUnsafeCode("process.exit(1)").safe, false);
  assert.equal(scanForUnsafeCode("await import('child_process')").safe, false);
  assert.equal(scanForUnsafeCode("eval('2+2')").safe, false);
});

// --- 5. destructive Safe API calls invoke ProtectionService ---------------

/** A ProtectionService that counts how often its gates are consulted. */
class SpyProtection extends ProtectionService {
  breakCalls = 0;
  placeCalls = 0;
  override canBreakBlock(block: BlockRef, context: ActionContext): BreakDecision {
    this.breakCalls++;
    return super.canBreakBlock(block, context);
  }
  override canPlaceBlock(
    position: Parameters<ProtectionService["canPlaceBlock"]>[0],
    blockName: string,
    context: ActionContext,
  ): PlaceDecision {
    this.placeCalls++;
    return super.canPlaceBlock(position, blockName, context);
  }
}

test("destructive Safe API calls route through ProtectionService", async () => {
  const spy = new SpyProtection({ regions: [vault] });
  const world = new MockWorld({
    // a natural tree well outside the vault
    blocks: { "50,64,50": "oak_log", "50,65,50": "oak_log", "50,66,50": "oak_leaves" },
  });
  const ctx = new MockSkillContext({
    protection: spy,
    world,
    position: { x: 50, y: 64, z: 50 },
    inventory: { stone: 8 },
    searchRadius: 100,
  });

  await ctx.gatherBlock("oak_log", 2);
  assert.ok(spy.breakCalls > 0, "gatherBlock consulted canBreakBlock");

  await ctx.placeBlock("stone", { x: 60, y: 64, z: 60 });
  assert.ok(spy.placeCalls > 0, "placeBlock consulted canPlaceBlock");
});

// --- 6. gatherBlock skips protected candidates ----------------------------

test("gatherBlock skips protected candidates and harvests only safe trees", async () => {
  const protection = new ProtectionService({ regions: [vault] });
  const world = new MockWorld({
    blocks: {
      // inside the vault region -> must be skipped
      "5,64,5": "oak_log",
      // a wild tree outside the region -> harvestable
      "50,64,50": "oak_log",
      "50,65,50": "oak_log",
      "50,66,50": "oak_leaves",
    },
  });
  const ctx = new MockSkillContext({
    protection,
    world,
    position: { x: 0, y: 64, z: 0 },
    searchRadius: 200,
  });

  const result = await ctx.gatherBlock("oak_log", 10);
  assert.equal(result.gathered, 2); // only the two wild logs
  assert.ok(result.skipped.some((s) => /protected region/i.test(s.reason)));
  // the protected log is still in the world
  assert.ok(world.blockAt({ x: 5, y: 64, z: 5 }));
});

test("gatherBlock reports a suggestion when nothing safe remains", async () => {
  const protection = new ProtectionService({ regions: [vault] });
  const world = new MockWorld({ blocks: { "5,64,5": "oak_log" } });
  const ctx = new MockSkillContext({
    protection,
    world,
    position: { x: 0, y: 64, z: 0 },
    searchRadius: 200,
  });
  const result = await ctx.gatherBlock("oak_log", 4);
  assert.equal(result.gathered, 0);
  assert.match(result.suggestion ?? "", /explore farther/i);
});

// --- 7. buildBlueprint refuses to clear protected blocks ------------------

test("buildBlueprint refuses to clear protected blocks but places elsewhere", async () => {
  const protection = new ProtectionService();
  const world = new MockWorld({ blocks: { "0,65,0": "chest" } });
  const ctx = new MockSkillContext({ protection, world, inventory: { stone: 16 } });

  const result = await ctx.buildBlueprint({
    name: "wall",
    blocks: [
      { position: { x: 0, y: 65, z: 0 }, blockName: "stone" }, // over a chest
      { position: { x: 1, y: 65, z: 0 }, blockName: "stone" }, // empty
    ],
  });

  assert.equal(result.placed.length, 1);
  assert.deepEqual(result.placed[0], { x: 1, y: 65, z: 0 });
  assert.equal(result.skippedProtected.length, 1);
  assert.equal(result.skippedProtected[0]!.blockName, "chest");
  // chest survived; stone placed at the empty cell
  assert.equal(world.blockAt({ x: 0, y: 65, z: 0 })?.name, "chest");
  assert.equal(world.blockAt({ x: 1, y: 65, z: 0 })?.name, "stone");
});

test("buildBlueprint clears protected blocks when protection is disabled (two-key)", async () => {
  const protection = new ProtectionService({
    overrideConfigAllowed: true,
    overrideRunRequested: true,
  });
  const world = new MockWorld({ blocks: { "0,65,0": "chest" } });
  const ctx = new MockSkillContext({ protection, world });
  const result = await ctx.buildBlueprint({
    blocks: [{ position: { x: 0, y: 65, z: 0 }, blockName: "stone" }],
  });
  assert.equal(result.placed.length, 1);
  assert.equal(result.skippedProtected.length, 0);
  assert.equal(world.blockAt({ x: 0, y: 65, z: 0 })?.name, "stone");
});

// --- 8. protection events are logged through the Safe API -----------------

test("denied destructive Safe API calls log protection events", async () => {
  const events: ProtectionEvent[] = [];
  const protection = new ProtectionService({
    regions: [vault],
    recordEvent: (e) => events.push(e),
  });
  const world = new MockWorld();
  const ctx = new MockSkillContext({ protection, world, inventory: { stone: 1 } });

  // Placing inside the protected region must be refused AND logged.
  await assert.rejects(
    () => ctx.placeBlock("stone", { x: 5, y: 64, z: 5 }),
    (err: unknown) => err instanceof ProtectionViolationError,
  );

  assert.ok(events.length >= 1);
  const denied = events.find((e) => e.decision === "denied");
  assert.ok(denied);
  assert.equal(denied.action, "place");
  assert.equal(denied.matchedRegion, "vault");
});

test("placeBlock throws a normalized protection violation for protected block types", async () => {
  const protection = new ProtectionService();
  const world = new MockWorld({ blocks: { "2,64,2": "chest" } });
  const ctx = new MockSkillContext({ protection, world, inventory: { stone: 1 } });
  // Replacing a chest requires breaking it first -> protected block type.
  await assert.rejects(
    () => ctx.placeBlock("stone", { x: 2, y: 64, z: 2 }),
    (err: unknown) =>
      err instanceof ProtectionViolationError && err.code === "PROTECTED_BLOCK_VIOLATION",
  );
});
