import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config/index.js";
import { ProtectionService } from "../src/safety/protectionService.js";
import type { ProtectedRegion } from "../src/safety/regions.js";
import type { Bounds } from "../src/types/index.js";
import type { BotAdapter } from "../src/live/index.js";
import {
  assertBaritoneTaskSafe,
  BaritoneBackend,
  MineflayerBackend,
  createExecutionBackend,
} from "../src/live/index.js";

const REGION: ProtectedRegion = {
  name: "base",
  dimension: "overworld",
  min: { x: -10, y: 0, z: -10 },
  max: { x: 10, y: 100, z: 10 },
};

const INSIDE: Bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 5, y: 70, z: 5 } };
const OUTSIDE: Bounds = { min: { x: 500, y: 64, z: 500 }, max: { x: 510, y: 70, z: 510 } };

function protectionWithRegion(): ProtectionService {
  return new ProtectionService({ regions: [REGION] });
}

// --- the task-safety gate (fail-closed) -----------------------------------

test("assertBaritoneTaskSafe refuses an area overlapping a protected region", () => {
  const protection = protectionWithRegion();
  assert.throws(
    () =>
      assertBaritoneTaskSafe(INSIDE, "overworld", protection, {
        destructive: false,
        canEnforceBlockLevelProtection: true,
      }),
    /protected region/i,
  );
});

test("assertBaritoneTaskSafe fails closed on destructive tasks without block-level protection", () => {
  const protection = protectionWithRegion();
  assert.throws(
    () =>
      assertBaritoneTaskSafe(OUTSIDE, "overworld", protection, {
        destructive: true,
        canEnforceBlockLevelProtection: false,
      }),
    /per-block protection|disabled/i,
  );
});

test("assertBaritoneTaskSafe allows non-destructive tasks outside protected regions", () => {
  const protection = protectionWithRegion();
  assert.doesNotThrow(() =>
    assertBaritoneTaskSafe(OUTSIDE, "overworld", protection, {
      destructive: false,
      canEnforceBlockLevelProtection: false,
    }),
  );
});

test("assertBaritoneTaskSafe allows bounded destructive tasks when block-level protection is proven", () => {
  const protection = protectionWithRegion();
  assert.doesNotThrow(() =>
    assertBaritoneTaskSafe(OUTSIDE, "overworld", protection, {
      destructive: true,
      canEnforceBlockLevelProtection: true,
    }),
  );
});

// --- the Baritone placeholder ---------------------------------------------

test("BaritoneBackend defaults to no block-level protection and fails destructive ops closed", async () => {
  const backend = new BaritoneBackend({
    protection: new ProtectionService(),
    dimension: "overworld",
  });
  assert.equal(backend.enforcesBlockLevelProtection, false);
  await assert.rejects(() => backend.mineBlockType("stone", 64), /per-block protection|disabled/i);
  await assert.rejects(() => backend.buildSchematic("/tmp/x.schem"), /per-block protection|disabled/i);
});

test("BaritoneBackend refuses to navigate into a protected region", async () => {
  const backend = new BaritoneBackend({
    protection: protectionWithRegion(),
    dimension: "overworld",
  });
  await assert.rejects(() => backend.navigateTo({ x: 0, y: 64, z: 0 }), /protected region/i);
});

test("BaritoneBackend.mineArea refuses an area overlapping a protected region", async () => {
  const backend = new BaritoneBackend({
    protection: protectionWithRegion(),
    dimension: "overworld",
    canEnforceBlockLevelProtection: true, // even with enforcement, region overlap is refused
  });
  await assert.rejects(() => backend.mineArea("stone", INSIDE), /protected region/i);
});

// --- the default backend ---------------------------------------------------

test("createExecutionBackend returns the Mineflayer pathfinder, even with Baritone enabled", () => {
  const cfg = loadConfig({ ENABLE_BARITONE_BACKEND: "true" });
  let warned = "";
  const logger = {
    debug() {},
    info() {},
    warn(msg: string) {
      warned = msg;
    },
    error() {},
  } as unknown as Parameters<typeof createExecutionBackend>[1]["logger"];

  const adapter = {
    async navigateNear() {},
  } as unknown as BotAdapter;

  const backend = createExecutionBackend(cfg, {
    adapter,
    protection: new ProtectionService(),
    dimension: "overworld",
    ...(logger ? { logger } : {}),
  });
  assert.equal(backend.name, "mineflayer-pathfinder");
  assert.match(warned, /placeholder|fail-closed/i);
});

test("MineflayerBackend navigates via the adapter and defers bulk ops to the Safe API", async () => {
  const calls: Array<{ x: number; y: number; z: number }> = [];
  const adapter = {
    async navigateNear(pos: { x: number; y: number; z: number }) {
      calls.push(pos);
    },
  } as unknown as BotAdapter;
  const backend = new MineflayerBackend(adapter);
  await backend.navigateTo({ x: 1, y: 2, z: 3 });
  assert.deepEqual(calls, [{ x: 1, y: 2, z: 3 }]);
  await assert.rejects(() => backend.mineBlockType("stone", 8), /Safe API/i);
  await assert.rejects(() => backend.buildSchematic("/tmp/x.schem"), /buildBlueprint/i);
});
