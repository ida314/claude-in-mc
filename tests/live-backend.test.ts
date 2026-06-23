import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config/index.js";
import { createLogger } from "../src/logger/index.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { ProtectionService, type ProtectionEvent } from "../src/safety/protectionService.js";
import { normalizeBlockName } from "../src/safety/blocks.js";
import { ActionError } from "../src/skills/errors.js";
import type { ProtectedRegion } from "../src/safety/regions.js";
import type { Bounds, Dimension, Position } from "../src/types/index.js";
import type { BlockRef } from "../src/safety/protectionService.js";

import {
  connectionOptionsFromConfig,
  toInventorySummary,
  configureSafeMovements,
  SAFE_MOVEMENT_FLAGS,
  LiveBot,
  LiveSkillContext,
  assertLiveExecutionEnabled,
  type AdapterItem,
  type BotAdapter,
  type SafeMovementsShape,
} from "../src/live/index.js";
import type { BotSession, BotSessionFactory } from "../src/live/mineflayerAdapter.js";

const logger = createLogger({ console: false });

// --- a fake adapter backed by an in-memory MockWorld -----------------------

interface FakeOptions {
  inventory?: Record<string, number>;
  position?: Position;
  dimension?: Dimension;
}

class FakeBotAdapter implements BotAdapter {
  readonly username = "TestBot";
  health = 20;
  food = 18;
  private pos: Position;
  private readonly dim: Dimension;
  private readonly inv: Map<string, number>;

  readonly digged: Position[] = [];
  readonly placed: Array<{ position: Position; blockName: string }> = [];
  readonly navigated: Position[] = [];
  navigateFails = false;
  craftImpl?: (itemName: string, count: number) => Promise<void>;
  smeltImpl?: (itemName: string, count: number) => Promise<void>;

  constructor(
    private readonly world: MockWorld,
    opts: FakeOptions = {},
  ) {
    this.inv = new Map(Object.entries(opts.inventory ?? {}));
    this.pos = opts.position ?? { x: 0, y: 64, z: 0 };
    this.dim = opts.dimension ?? "overworld";
  }

  getPosition(): Position {
    return { ...this.pos };
  }
  getHealth(): number {
    return this.health;
  }
  getFood(): number {
    return this.food;
  }
  getDimension(): Dimension {
    return this.dim;
  }
  listItems(): AdapterItem[] {
    return [...this.inv].filter(([, c]) => c > 0).map(([name, count]) => ({ name, count }));
  }
  inventorySlots(): { used: number; total: number } {
    return { used: this.listItems().length, total: 36 };
  }
  blockAt(pos: Position): BlockRef | null {
    return this.world.blockAt(pos);
  }
  findBlocks(blockName: string, maxDistance: number, count: number): Position[] {
    return this.world.findBlocks(blockName, this.pos, maxDistance, count);
  }
  scan(bounds: Bounds): { blocks: Record<string, number>; entities: Record<string, number> } {
    return this.world.scan(bounds);
  }
  async navigateNear(pos: Position): Promise<void> {
    if (this.navigateFails) throw new Error("path blocked without digging");
    this.navigated.push({ ...pos });
    this.pos = { ...pos };
  }
  async digBlock(pos: Position): Promise<void> {
    const prior = this.world.removeBlock(pos);
    this.digged.push({ ...pos });
    if (prior) {
      const id = normalizeBlockName(prior);
      this.inv.set(id, (this.inv.get(id) ?? 0) + 1);
    }
  }
  async placeBlock(pos: Position, blockName: string): Promise<void> {
    if ((this.inv.get(blockName) ?? 0) < 1) throw new Error(`no ${blockName} to place`);
    this.world.setBlock(pos, blockName);
    this.placed.push({ position: { ...pos }, blockName });
    this.inv.set(blockName, (this.inv.get(blockName) ?? 0) - 1);
  }
  async equipBestToolFor(): Promise<string | null> {
    return "iron_axe";
  }
  async craft(itemName: string, count: number): Promise<void> {
    if (this.craftImpl) return this.craftImpl(itemName, count);
    this.inv.set(itemName, (this.inv.get(itemName) ?? 0) + count);
  }
  async smelt(itemName: string, count: number): Promise<void> {
    if (this.smeltImpl) return this.smeltImpl(itemName, count);
    this.inv.set(itemName, (this.inv.get(itemName) ?? 0) + count);
  }
  async chat(): Promise<void> {}
  quit(): void {}
}

function protectionWith(
  regions: ProtectedRegion[],
  events: ProtectionEvent[],
): ProtectionService {
  return new ProtectionService({ regions, recordEvent: (e) => events.push(e) });
}

const base: ProtectedRegion = {
  name: "base",
  dimension: "overworld",
  min: { x: 0, y: 60, z: 0 },
  max: { x: 10, y: 80, z: 10 },
};

// --- 1. live backend construction from config ------------------------------

test("connectionOptionsFromConfig derives the bot connection from config", () => {
  const cfg = loadConfig({
    MINECRAFT_HOST: "mc.example.test",
    MINECRAFT_PORT: "25599",
    MINECRAFT_USERNAME: "Tester",
    MINECRAFT_AUTH: "microsoft",
  });
  const opts = connectionOptionsFromConfig(cfg);
  assert.deepEqual(opts, {
    host: "mc.example.test",
    port: 25599,
    username: "Tester",
    auth: "microsoft",
  });
});

test("LiveBot reads its connection target from config and builds a live context", async () => {
  const cfg = loadConfig({ ENABLE_LIVE_EXECUTION: "true", MINECRAFT_HOST: "host.test", MINECRAFT_PORT: "1234" });
  const adapter = new FakeBotAdapter(new MockWorld(), { inventory: { stone: 4 } });
  const factory: BotSessionFactory = async () =>
    ({ adapter, onReady() {}, onClose() {}, quit() {} }) as BotSession;

  const bot = new LiveBot(cfg, { logger, sessionFactory: factory });
  assert.equal(bot.options.host, "host.test");
  assert.equal(bot.options.port, 1234);

  const connected = await bot.connect();
  assert.equal(connected, adapter);
  assert.equal(bot.connected, true);

  const ctx = bot.makeContext(new ProtectionService({}), {});
  assert.ok(ctx instanceof LiveSkillContext);
  assert.deepEqual(await ctx.getPosition(), { x: 0, y: 64, z: 0 });
});

// --- 2. live execution disabled by default ---------------------------------

test("live execution is disabled by default and the gate refuses to connect", async () => {
  const off = loadConfig({});
  assert.equal(off.features.liveExecution, false);
  assert.throws(() => assertLiveExecutionEnabled(off), /Live execution is disabled/);

  const adapter = new FakeBotAdapter(new MockWorld());
  const factory: BotSessionFactory = async () =>
    ({ adapter, onReady() {}, onClose() {}, quit() {} }) as BotSession;
  const bot = new LiveBot(off, { logger, sessionFactory: factory });
  await assert.rejects(() => bot.connect(), /Live execution is disabled/);

  // …and is allowed only when explicitly turned on.
  const on = loadConfig({ ENABLE_LIVE_EXECUTION: "true" });
  assert.doesNotThrow(() => assertLiveExecutionEnabled(on));
});

// --- 3. destructive methods require ProtectionService clearance ------------

test("placeBlock inside a protected region is refused and never reaches the adapter", async () => {
  const events: ProtectionEvent[] = [];
  const world = new MockWorld();
  const adapter = new FakeBotAdapter(world, { inventory: { stone: 8 }, position: { x: 0, y: 64, z: 0 } });
  const ctx = new LiveSkillContext({ adapter, protection: protectionWith([base], events) });

  await assert.rejects(
    () => ctx.placeBlock("stone", { x: 5, y: 64, z: 5 }),
    (err) => err instanceof ActionError && err.code === "PROTECTED_REGION_VIOLATION",
  );
  assert.equal(adapter.placed.length, 0); // the adapter primitive was never called
  assert.equal(world.blockAt({ x: 5, y: 64, z: 5 }), null); // nothing was placed
  assert.ok(events.some((e) => e.decision === "denied" && e.action === "place"));
});

test("a protected block break is never dug", async () => {
  const events: ProtectionEvent[] = [];
  // a chest is a protected block type; clearArea must skip it.
  const world = new MockWorld({ blocks: { "5,64,5": "chest", "6,64,5": "dirt" } });
  const adapter = new FakeBotAdapter(world, { position: { x: 6, y: 64, z: 5 } });
  const ctx = new LiveSkillContext({ adapter, protection: protectionWith([], events) });

  const result = await ctx.clearArea({ min: { x: 5, y: 64, z: 5 }, max: { x: 6, y: 64, z: 5 } });
  assert.deepEqual(adapter.digged, [{ x: 6, y: 64, z: 5 }]); // only the dirt
  assert.equal(world.blockAt({ x: 5, y: 64, z: 5 })?.name, "chest"); // chest still standing
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]?.blockName, "chest");
});

// --- 4. pathfinder configured not to break blocks by default ---------------

test("configureSafeMovements disables digging, door-opening and scaffolding", () => {
  const movements = configureSafeMovements({} as SafeMovementsShape);
  assert.equal(movements.canDig, false);
  assert.equal(movements.canOpenDoors, false);
  assert.equal(movements.allow1by1towers, false);
  assert.equal(movements.dontMineUnderFallingBlock, true);
  assert.deepEqual(movements.scafoldingBlocks, []);
  assert.equal(movements.digCost, Number.POSITIVE_INFINITY);
  // the exported, documented profile agrees
  assert.equal(SAFE_MOVEMENT_FLAGS.canDig, false);
});

// --- 5. gatherBlock filters unsafe targets ---------------------------------

test("gatherBlock harvests only safe natural trees, skipping protected/base-adjacent wood", async () => {
  const events: ProtectionEvent[] = [];
  const world = new MockWorld({
    blocks: {
      // a wild oak with leaves, well away from the base — harvestable
      "30,64,30": "oak_log",
      "30,65,30": "oak_log",
      "30,66,30": "oak_log",
      "30,67,30": "oak_leaves",
      // an oak inside the protected region — must be skipped
      "5,64,5": "oak_log",
      // an oak hugging a chest (base marker) — must be skipped
      "40,64,40": "oak_log",
      "41,64,40": "chest",
    },
  });
  const adapter = new FakeBotAdapter(world, { position: { x: 0, y: 64, z: 0 } });
  const ctx = new LiveSkillContext({
    adapter,
    protection: protectionWith([base], events),
    searchRadius: 80,
  });

  const result = await ctx.gatherBlock("oak_log", 2);

  assert.equal(result.gathered, 2);
  // every dug position is on the wild tree (x === 30); none is protected
  assert.ok(adapter.digged.every((p) => p.x === 30));
  assert.ok(!adapter.digged.some((p) => p.x === 5 || p.x === 40));
  // the protected + base-adjacent candidates were reported as skipped
  assert.ok(result.skipped.some((s) => s.position.x === 5));
  assert.ok(result.skipped.some((s) => s.position.x === 40));
  // and the denials were logged through ProtectionService
  assert.ok(events.some((e) => e.decision === "denied"));
});

test("gatherBlock with no safe candidates gathers nothing and suggests exploring", async () => {
  const world = new MockWorld({ blocks: { "5,64,5": "oak_log", "6,64,5": "chest" } });
  const adapter = new FakeBotAdapter(world, { position: { x: 5, y: 64, z: 5 } });
  const ctx = new LiveSkillContext({ adapter, protection: protectionWith([base], []), searchRadius: 32 });

  const result = await ctx.gatherBlock("oak_log", 4);
  assert.equal(result.gathered, 0);
  assert.equal(adapter.digged.length, 0);
  assert.ok(result.suggestion);
});

// --- 6. crafting failure normalization -------------------------------------

test("craftItem normalizes a missing recipe to RECIPE_MISSING", async () => {
  const adapter = new FakeBotAdapter(new MockWorld(), { inventory: {} });
  adapter.craftImpl = async () => {
    throw new Error("no recipe known for diamond_pickaxe");
  };
  const ctx = new LiveSkillContext({ adapter, protection: new ProtectionService({}) });
  await assert.rejects(
    () => ctx.craftItem("diamond_pickaxe", 1),
    (err) => err instanceof ActionError && err.code === "RECIPE_MISSING",
  );
});

test("craftItem normalizes a no-op craft (count unchanged) to CRAFTING_FAILED", async () => {
  const adapter = new FakeBotAdapter(new MockWorld(), { inventory: { oak_log: 1 } });
  adapter.craftImpl = async () => {
    /* pretend to craft but produce nothing */
  };
  const ctx = new LiveSkillContext({ adapter, protection: new ProtectionService({}) });
  await assert.rejects(
    () => ctx.craftItem("oak_planks", 4),
    (err) => err instanceof ActionError && err.code === "CRAFTING_FAILED",
  );
});

test("craftItem succeeds and verifies the post-craft count", async () => {
  const adapter = new FakeBotAdapter(new MockWorld(), { inventory: { oak_log: 4 } });
  const ctx = new LiveSkillContext({ adapter, protection: new ProtectionService({}) });
  await assert.doesNotReject(() => ctx.craftItem("oak_planks", 4));
  const inv = await ctx.getInventory();
  assert.equal(inv.items.oak_planks, 4);
});

// --- 7. inventory summary conversion ---------------------------------------

test("toInventorySummary merges stacks by id and reports slot usage", () => {
  const items: AdapterItem[] = [
    { name: "oak_log", count: 64 },
    { name: "oak_log", count: 9 },
    { name: "cobblestone", count: 32 },
    { name: "air", count: 0 }, // ignored: zero count
  ];
  const summary = toInventorySummary(items, { used: 3, total: 36 });
  assert.deepEqual(summary.items, { oak_log: 73, cobblestone: 32 });
  assert.equal(summary.usedSlots, 3);
  assert.equal(summary.totalSlots, 36);
});
