import { test } from "node:test";
import assert from "node:assert/strict";

import type { Dimension, Position } from "../src/types/index.js";
import {
  ProtectedRegionSchema,
  findRegionAt,
  normalizeRegion,
  regionContains,
  type ProtectedRegion,
} from "../src/safety/regions.js";
import {
  blockMatchesType,
  isProtectedBlockType,
  isWoodLike,
} from "../src/safety/blocks.js";
import {
  ProtectionService,
  selectHarvestableLogs,
  type LogCandidate,
  type ProtectionEvent,
  type WorldView,
} from "../src/safety/protectionService.js";

const base: ProtectedRegion = {
  name: "main_base",
  dimension: "overworld",
  min: { x: -100, y: -64, z: -100 },
  max: { x: 100, y: 320, z: 100 },
  tags: ["base"],
};

/** A grid-backed WorldView for tests. Unknown cells return null. */
function gridView(blocks: Record<string, string>): WorldView {
  return {
    blockAt(pos: Position) {
      const name = blocks[`${pos.x},${pos.y},${pos.z}`];
      return name ? { name, position: pos } : null;
    },
  };
}

// --- region geometry ------------------------------------------------------

test("position inside a protected cuboid is detected", () => {
  assert.equal(regionContains(base, { x: 0, y: 64, z: 0 }), true);
  assert.equal(regionContains(base, { x: -100, y: -64, z: 100 }), true); // corners inclusive
  assert.equal(
    findRegionAt([base], { x: 10, y: 70, z: -20 }, "overworld"),
    base,
  );
});

test("position outside a protected cuboid is not protected", () => {
  assert.equal(regionContains(base, { x: 101, y: 64, z: 0 }), false);
  assert.equal(regionContains(base, { x: 0, y: 400, z: 0 }), false);
  assert.equal(
    findRegionAt([base], { x: 0, y: 64, z: 0 }, "nether"),
    undefined, // right cuboid, wrong dimension
  );
});

test("normalizeRegion orders swapped corners", () => {
  const swapped: ProtectedRegion = {
    name: "r",
    dimension: "overworld",
    min: { x: 10, y: 10, z: 10 },
    max: { x: -10, y: -10, z: -10 },
  };
  const n = normalizeRegion(swapped);
  assert.deepEqual(n.min, { x: -10, y: -10, z: -10 });
  assert.deepEqual(n.max, { x: 10, y: 10, z: 10 });
  assert.equal(regionContains(swapped, { x: 0, y: 0, z: 0 }), true);
});

test("ProtectedRegionSchema validates the example shape", () => {
  assert.doesNotThrow(() => ProtectedRegionSchema.parse(base));
});

// --- block type detection -------------------------------------------------

test("protected block type detection matches families, not substrings", () => {
  assert.equal(isProtectedBlockType("chest"), true);
  assert.equal(isProtectedBlockType("minecraft:trapped_chest"), true);
  assert.equal(isProtectedBlockType("oak_door"), true);
  assert.equal(isProtectedBlockType("wall_torch"), true);
  assert.equal(isProtectedBlockType("white_bed"), true);
  assert.equal(isProtectedBlockType("stone_pressure_plate"), true);

  // Must NOT over-match:
  assert.equal(isProtectedBlockType("bedrock"), false); // "bed" must not hit "bedrock"
  assert.equal(isProtectedBlockType("oak_log"), false);
  assert.equal(isProtectedBlockType("stone"), false);
  assert.equal(blockMatchesType("bedrock", "bed"), false);
  assert.equal(isWoodLike("oak_log"), true);
  assert.equal(isWoodLike("stone"), false);
});

// --- fail-closed ----------------------------------------------------------

test("uncertain decisions (missing id/position) fail closed", () => {
  const svc = new ProtectionService({ regions: [base] });
  const noName = svc.canBreakBlock(
    { name: "", position: { x: 0, y: 0, z: 0 } },
    { dimension: "overworld" },
  );
  assert.equal(noName.allowed, false);
  assert.equal(noName.confidence, "uncertain");

  const noPos = svc.canBreakBlock(
    { name: "stone", position: null },
    { dimension: "overworld" },
  );
  assert.equal(noPos.allowed, false);
  assert.equal(noPos.confidence, "uncertain");
});

test("breaking a protected block type outside any region is denied", () => {
  const svc = new ProtectionService({});
  const d = svc.canBreakBlock(
    { name: "chest", position: { x: 9999, y: 64, z: 9999 } },
    { dimension: "overworld" },
  );
  assert.equal(d.allowed, false);
  assert.match(d.matchedRule ?? "", /protected_block_type/);
});

// --- event logging --------------------------------------------------------

test("denied break and place attempts are logged", () => {
  const events: ProtectionEvent[] = [];
  const svc = new ProtectionService({
    regions: [base],
    recordEvent: (e) => events.push(e),
  });

  const brk = svc.canBreakBlock(
    { name: "oak_log", position: { x: 0, y: 64, z: 0 } },
    { dimension: "overworld", goalId: "goal_1", subgoalId: "sub_1" },
  );
  assert.equal(brk.allowed, false);

  const place = svc.canPlaceBlock(
    { x: 0, y: 64, z: 0 },
    "cobblestone",
    { dimension: "overworld" },
  );
  assert.equal(place.allowed, false);

  assert.equal(events.length, 2);
  assert.equal(events[0]?.decision, "denied");
  assert.equal(events[0]?.action, "break");
  assert.equal(events[0]?.matchedRegion, "main_base");
  assert.equal(events[0]?.goalId, "goal_1");
  assert.equal(events[1]?.action, "place");
});

// --- two-key override -----------------------------------------------------

test("override requires BOTH config allowance and an explicit run option", () => {
  const blockInBase: LogCandidate = { name: "oak_log", position: { x: 0, y: 64, z: 0 } };
  const ctx = { dimension: "overworld" as Dimension };

  // Neither key: protected.
  assert.equal(new ProtectionService({ regions: [base] }).canBreakBlock(blockInBase, ctx).allowed, false);

  // Config only: still protected (run option missing).
  assert.equal(
    new ProtectionService({ regions: [base], overrideConfigAllowed: true }).canBreakBlock(blockInBase, ctx).allowed,
    false,
  );

  // Run option only: still protected (config missing).
  assert.equal(
    new ProtectionService({ regions: [base], overrideRunRequested: true }).canBreakBlock(blockInBase, ctx).allowed,
    false,
  );

  // Both keys: bypassed, and the bypass is recorded.
  const events: ProtectionEvent[] = [];
  const svc = new ProtectionService({
    regions: [base],
    overrideConfigAllowed: true,
    overrideRunRequested: true,
    recordEvent: (e) => events.push(e),
  });
  const d = svc.canBreakBlock(blockInBase, ctx);
  assert.equal(d.allowed, true);
  assert.equal(svc.protectionDisabled, true);
  assert.equal(events[0]?.decision, "allowed_by_override");
});

// --- harvest candidate filtering ------------------------------------------

test("harvest filtering skips logs inside a protected base", () => {
  const svc = new ProtectionService({ regions: [base] });
  // A natural-looking tree (log column + leaves) but INSIDE the base region.
  const view = gridView({
    "0,65,0": "oak_log",
    "0,66,0": "oak_log",
    "1,66,0": "oak_leaves",
    "0,67,0": "oak_leaves",
  });
  const candidates: LogCandidate[] = [{ name: "oak_log", position: { x: 0, y: 65, z: 0 } }];
  const result = selectHarvestableLogs(svc, candidates, view, { dimension: "overworld" });
  assert.equal(result.harvestable.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0]?.decision.matchedRegion, "main_base");
  assert.match(result.suggestion ?? "", /explore farther/i);
});

test("harvest filtering skips wood adjacent to chests/doors/torches", () => {
  const svc = new ProtectionService({}); // no regions; rely on adjacency
  const far = (z: number): Position => ({ x: 9000, y: 64, z });

  // Three "wild" logs far from any region, each touching a base marker.
  const view = gridView({
    // log touching a chest
    "9000,64,0": "oak_log",
    "9001,64,0": "chest",
    // log touching a door
    "9000,64,5": "oak_log",
    "9000,65,5": "oak_door",
    // log touching a torch
    "9000,64,10": "oak_log",
    "9001,64,10": "wall_torch",
    // a genuinely natural tree (column + leaves, no markers)
    "9000,64,20": "oak_log",
    "9000,65,20": "oak_log",
    "9001,65,20": "oak_leaves",
  });

  const candidates: LogCandidate[] = [
    { name: "oak_log", position: far(0) },
    { name: "oak_log", position: far(5) },
    { name: "oak_log", position: far(10) },
    { name: "oak_log", position: far(20) },
  ];

  const result = selectHarvestableLogs(svc, candidates, view, { dimension: "overworld" });
  // Only the natural tree at z=20 survives.
  assert.equal(result.harvestable.length, 1);
  assert.deepEqual(result.harvestable[0]?.position, far(20));

  const rejectedRules = result.rejected.map((r) => r.decision.matchedRule);
  assert.ok(rejectedRules.every((r) => r?.startsWith("adjacent_to_base_block")));
  assert.equal(result.rejected.length, 3);
});
