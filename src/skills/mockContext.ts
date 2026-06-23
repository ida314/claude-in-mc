/**
 * A mock {@link SkillContext} for tests and dry-runs.
 *
 * It implements the full Safe Skill API against an in-memory {@link MockWorld}
 * and a real {@link ProtectionService}, so generated skills can be exercised
 * end-to-end without a Minecraft server. Crucially, every destructive method
 * (gather/place/build, and any replace) is routed through ProtectionService
 * BEFORE it mutates the world and FAILS CLOSED when safety is uncertain — the
 * same guarantee the live executor must provide. Each action emits a structured
 * observation through the optional sink.
 */

import type {
  Bounds,
  Dimension,
  InventorySummary,
  Position,
} from "../types/index.js";
import { isWoodLike, normalizeBlockName } from "../safety/blocks.js";
import type { ActionContext } from "../safety/protectionService.js";
import {
  ProtectionService,
  selectHarvestableLogs,
  type LogCandidate,
} from "../safety/protectionService.js";
import {
  ActionError,
  ProtectionViolationError,
  normalizeError,
} from "./errors.js";
import type { StructuredObservation } from "./observations.js";
import { MockWorld } from "./mockWorld.js";
import type {
  Blueprint,
  BuildResult,
  ClearResult,
  GatherResult,
  ScanResult,
  SkillContext,
  SkippedBlock,
  WaitCondition,
} from "./context.js";

export interface MockContextOptions {
  protection: ProtectionService;
  world?: MockWorld;
  dimension?: Dimension;
  position?: Position;
  health?: number;
  hunger?: number;
  /** Starting inventory: item id → count. */
  inventory?: Record<string, number>;
  /** Tools the bot owns, e.g. ["wooden_pickaxe", "stone_axe"]. */
  tools?: string[];
  /** Total inventory slots (for INVENTORY_FULL accounting). Default 36. */
  totalSlots?: number;
  /** Crafting recipes: output id → required inputs (per single output). */
  recipes?: Record<string, { inputs: Record<string, number>; output?: number }>;
  /** Smelting map: output id → input id consumed (1:1 by default). */
  smelting?: Record<string, { input: string; output?: number }>;
  /** Default search radius for gatherBlock/findNearbyBlocks. Default 32. */
  searchRadius?: number;
  /** Sink for structured observations (e.g. runObservationSink(runId)). */
  observationSink?: (obs: StructuredObservation) => void;
  /** Goal/subgoal ids threaded into protection events + observations. */
  goalId?: string;
  subgoalId?: string;
  activeTask?: string;
  /** Injectable clock for deterministic timestamps in tests. */
  clock?: () => number;
}

/** Material ranking used to pick the "best" tool. Higher is better. */
const MATERIAL_RANK: Record<string, number> = {
  netherite: 6,
  diamond: 5,
  iron: 4,
  stone: 3,
  golden: 2,
  gold: 2,
  wooden: 1,
  wood: 1,
};

export class MockSkillContext implements SkillContext {
  readonly world: MockWorld;
  private readonly protection: ProtectionService;
  private readonly dimension: Dimension;
  private position: Position;
  private health: number;
  private hunger: number;
  private readonly inventory: Map<string, number>;
  private readonly tools: string[];
  private readonly totalSlots: number;
  private readonly recipes: NonNullable<MockContextOptions["recipes"]>;
  private readonly smelting: NonNullable<MockContextOptions["smelting"]>;
  private readonly searchRadius: number;
  private readonly sink: ((obs: StructuredObservation) => void) | undefined;
  private readonly goalId: string | undefined;
  private readonly subgoalId: string | undefined;
  private readonly activeTask: string | undefined;
  private readonly clock: () => number;

  private equipped: string | null = null;
  /** Chat lines the bot has said this tick (drained into observations). */
  private pendingMessages: string[] = [];
  /** Everything the bot has said, for inspection in tests. */
  readonly chatLog: string[] = [];

  constructor(opts: MockContextOptions) {
    this.protection = opts.protection;
    this.world = opts.world ?? new MockWorld();
    this.dimension = opts.dimension ?? "overworld";
    this.position = opts.position ?? { x: 0, y: 64, z: 0 };
    this.health = opts.health ?? 20;
    this.hunger = opts.hunger ?? 20;
    this.inventory = new Map(Object.entries(opts.inventory ?? {}));
    this.tools = [...(opts.tools ?? [])];
    this.totalSlots = opts.totalSlots ?? 36;
    this.recipes = opts.recipes ?? {};
    this.smelting = opts.smelting ?? {};
    this.searchRadius = opts.searchRadius ?? 32;
    this.sink = opts.observationSink;
    this.goalId = opts.goalId;
    this.subgoalId = opts.subgoalId;
    this.activeTask = opts.activeTask;
    this.clock = opts.clock ?? Date.now;
  }

  // --- perception ----------------------------------------------------------

  async getInventory(): Promise<InventorySummary> {
    return this.inventorySummary();
  }
  async getPosition(): Promise<Position> {
    return { ...this.position };
  }
  async getHealth(): Promise<number> {
    return this.health;
  }
  async getHunger(): Promise<number> {
    return this.hunger;
  }
  async getDimension(): Promise<Dimension> {
    return this.dimension;
  }

  async findNearbyBlocks(
    blockName: string,
    radius: number,
    limit: number,
  ): Promise<Position[]> {
    return this.world.findBlocks(blockName, this.position, radius, limit);
  }

  async scanArea(bounds: Bounds): Promise<ScanResult> {
    const { blocks, entities } = this.world.scan(bounds);
    return { bounds, blocks, entities };
  }

  // --- movement ------------------------------------------------------------

  async navigateTo(position: Position): Promise<void> {
    // The mock does not dig to reach the target; a digging path helper would
    // route each break through protection exactly like gatherBlock does.
    this.position = { ...position };
    this.record("navigateTo", `moved to ${fmt(position)}`);
  }

  // --- world mutation (protection-checked) ---------------------------------

  async gatherBlock(blockName: string, count: number): Promise<GatherResult> {
    const candidatesPos = this.world.findBlocks(
      blockName,
      this.position,
      this.searchRadius,
      Math.max(count * 8, 32),
    );

    if (candidatesPos.length === 0) {
      const err = new ActionError(
        "BLOCK_NOT_FOUND",
        `No ${blockName} found within ${this.searchRadius} blocks.`,
        { action: `gatherBlock ${blockName}`, worldState: { position: this.position } },
      );
      this.record(`gatherBlock ${blockName} x${count}`, "no candidates in range", err);
      throw err;
    }

    const candidates: LogCandidate[] = candidatesPos.map((pos) => ({
      position: pos,
      name: this.world.blockAt(pos)?.name ?? blockName,
    }));

    const skipped: SkippedBlock[] = [];
    let harvestable: LogCandidate[] = [];
    let suggestion: string | undefined;

    if (isWoodLike(blockName)) {
      // Wood uses the natural-tree + adjacency safeguards.
      const selection = selectHarvestableLogs(
        this.protection,
        candidates,
        this.world,
        this.actionCtx(`gatherBlock ${blockName}`),
      );
      harvestable = selection.harvestable;
      for (const r of selection.rejected) {
        skipped.push({
          position: r.candidate.position,
          blockName: r.candidate.name,
          reason: r.decision.reason,
        });
      }
      suggestion = selection.suggestion;
    } else {
      for (const c of candidates) {
        const decision = this.protection.canBreakBlock(
          { name: c.name, position: c.position },
          this.actionCtx(`gatherBlock ${blockName}`),
        );
        if (decision.allowed) harvestable.push(c);
        else
          skipped.push({
            position: c.position,
            blockName: c.name,
            reason: decision.reason,
          });
      }
      if (harvestable.length === 0) {
        suggestion = `No safe ${blockName} nearby (all candidates are protected). Explore farther before harvesting.`;
      }
    }

    const positions: Position[] = [];
    for (const c of harvestable) {
      if (positions.length >= count) break;
      this.world.removeBlock(c.position);
      this.addItem(normalizeBlockName(c.name), 1);
      positions.push(c.position);
    }

    const result: GatherResult = {
      gathered: positions.length,
      positions,
      skipped,
      ...(suggestion ? { suggestion } : {}),
    };
    this.record(
      `gatherBlock ${blockName} x${count}`,
      `gathered ${result.gathered}, skipped ${skipped.length}`,
    );
    return result;
  }

  async clearArea(bounds: Bounds): Promise<ClearResult> {
    const cleared: Position[] = [];
    const skipped: SkippedBlock[] = [];

    for (const { position, name } of this.world.blocksInBounds(bounds)) {
      const decision = this.protection.canBreakBlock(
        { name, position },
        this.actionCtx("clearArea"),
      );
      if (!decision.allowed) {
        // Skip protected blocks; leave them standing and report them.
        skipped.push({ position, blockName: name, reason: decision.reason });
        continue;
      }
      this.world.removeBlock(position);
      cleared.push(position);
    }

    this.record(
      "clearArea",
      `cleared ${cleared.length}, skipped ${skipped.length} protected`,
    );
    return { cleared, skipped };
  }

  async craftItem(itemName: string, count: number): Promise<void> {
    const recipe = this.recipes[itemName];
    if (!recipe) {
      throw new ActionError("RECIPE_MISSING", `No known recipe for ${itemName}.`, {
        action: `craftItem ${itemName}`,
      });
    }
    for (const [input, per] of Object.entries(recipe.inputs)) {
      const need = per * count;
      if (this.countItem(input) < need) {
        throw new ActionError(
          "ITEM_MISSING",
          `Cannot craft ${count} ${itemName}: need ${need} ${input}, have ${this.countItem(input)}.`,
          { action: `craftItem ${itemName}`, worldState: { input, need } },
        );
      }
    }
    for (const [input, per] of Object.entries(recipe.inputs)) {
      this.removeItem(input, per * count);
    }
    this.addItem(itemName, (recipe.output ?? 1) * count);
    this.record(`craftItem ${itemName} x${count}`, "crafted");
  }

  async smeltItem(itemName: string, count: number): Promise<void> {
    const recipe = this.smelting[itemName];
    if (!recipe) {
      throw new ActionError("RECIPE_MISSING", `No known smelting recipe for ${itemName}.`, {
        action: `smeltItem ${itemName}`,
      });
    }
    if (this.countItem(recipe.input) < count) {
      throw new ActionError(
        "ITEM_MISSING",
        `Cannot smelt ${count} ${itemName}: need ${count} ${recipe.input}, have ${this.countItem(recipe.input)}.`,
        { action: `smeltItem ${itemName}`, worldState: { input: recipe.input } },
      );
    }
    this.removeItem(recipe.input, count);
    this.addItem(itemName, (recipe.output ?? 1) * count);
    this.record(`smeltItem ${itemName} x${count}`, "smelted");
  }

  async equipBestTool(blockName: string): Promise<void> {
    // Pick the highest-material tool we own. Block-type matching is a later
    // refinement; the safe API surface is what matters here.
    let best: string | null = null;
    let bestRank = -1;
    for (const tool of this.tools) {
      const material = tool.split("_")[0] ?? "";
      const rank = MATERIAL_RANK[material] ?? 0;
      if (rank > bestRank) {
        bestRank = rank;
        best = tool;
      }
    }
    this.equipped = best;
    this.record(`equipBestTool ${blockName}`, best ? `equipped ${best}` : "no tool available");
  }

  async placeBlock(blockName: string, position: Position): Promise<void> {
    // If a block is already there, placing means replacing — that requires a
    // break check first, and fails closed if the existing block is protected.
    const existing = this.world.blockAt(position);
    if (existing?.name) {
      const breakDecision = this.protection.canBreakBlock(
        { name: existing.name, position },
        this.actionCtx(`placeBlock ${blockName}`),
      );
      if (!breakDecision.allowed) {
        throw this.protectionError(breakDecision, position, `placeBlock ${blockName}`);
      }
    }

    const placeDecision = this.protection.canPlaceBlock(
      position,
      blockName,
      this.actionCtx(`placeBlock ${blockName}`),
    );
    if (!placeDecision.allowed) {
      throw this.protectionError(placeDecision, position, `placeBlock ${blockName}`);
    }

    if (this.countItem(blockName) < 1) {
      throw new ActionError("ITEM_MISSING", `No ${blockName} in inventory to place.`, {
        action: `placeBlock ${blockName}`,
      });
    }

    this.removeItem(blockName, 1);
    this.world.setBlock(position, blockName);
    this.record(`placeBlock ${blockName}`, `placed at ${fmt(position)}`);
  }

  async buildBlueprint(blueprint: Blueprint): Promise<BuildResult> {
    const placed: Position[] = [];
    const skippedProtected: SkippedBlock[] = [];

    for (const { position, blockName } of blueprint.blocks) {
      const existing = this.world.blockAt(position);
      if (existing?.name) {
        const breakDecision = this.protection.canBreakBlock(
          { name: existing.name, position },
          this.actionCtx("buildBlueprint clear"),
        );
        if (!breakDecision.allowed) {
          // Refuse to clear protected blocks; leave the existing block intact.
          skippedProtected.push({
            position,
            blockName: existing.name,
            reason: breakDecision.reason,
          });
          continue;
        }
        this.world.removeBlock(position);
      }

      const placeDecision = this.protection.canPlaceBlock(
        position,
        blockName,
        this.actionCtx("buildBlueprint place"),
      );
      if (!placeDecision.allowed) {
        skippedProtected.push({ position, blockName, reason: placeDecision.reason });
        continue;
      }

      this.world.setBlock(position, blockName);
      placed.push(position);
    }

    this.record(
      `buildBlueprint ${blueprint.name ?? "(unnamed)"}`,
      `placed ${placed.length}, skipped ${skippedProtected.length} protected`,
    );
    return { placed, skippedProtected };
  }

  // --- control / IO --------------------------------------------------------

  async waitFor(condition: WaitCondition, timeoutMs: number): Promise<void> {
    const start = this.clock();
    for (;;) {
      if (await condition()) {
        this.record("waitFor", "condition met");
        return;
      }
      if (this.clock() - start >= timeoutMs) {
        const err = new ActionError(
          "TIMEOUT",
          `Condition not met within ${timeoutMs}ms.`,
          { action: "waitFor" },
        );
        this.record("waitFor", "timed out", err);
        throw err;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async say(message: string): Promise<void> {
    this.chatLog.push(message);
    this.pendingMessages.push(`say: ${message}`);
    this.record("say", message);
  }

  async logObservation(message: string): Promise<void> {
    this.pendingMessages.push(message);
    this.record("logObservation", message);
  }

  // --- internals -----------------------------------------------------------

  private actionCtx(action: string): ActionContext {
    return {
      dimension: this.dimension,
      action,
      view: this.world,
      ...(this.goalId ? { goalId: this.goalId } : {}),
      ...(this.subgoalId ? { subgoalId: this.subgoalId } : {}),
    };
  }

  private protectionError(
    decision: { reason: string; matchedRule?: string; matchedRegion?: string },
    position: Position,
    action: string,
  ): ProtectionViolationError {
    const code = decision.matchedRule?.startsWith("protected_block_type")
      ? "PROTECTED_BLOCK_VIOLATION"
      : "PROTECTED_REGION_VIOLATION";
    return new ProtectionViolationError(code, decision.reason, { action, position });
  }

  private inventorySummary(): InventorySummary {
    const items: Record<string, number> = {};
    for (const [name, count] of this.inventory) if (count > 0) items[name] = count;
    return {
      items,
      usedSlots: Object.keys(items).length,
      totalSlots: this.totalSlots,
    };
  }

  private countItem(name: string): number {
    return this.inventory.get(name) ?? 0;
  }
  private addItem(name: string, n: number): void {
    this.inventory.set(name, this.countItem(name) + n);
  }
  private removeItem(name: string, n: number): void {
    this.inventory.set(name, Math.max(0, this.countItem(name) - n));
  }

  /** Build and emit a structured observation for the action just taken. */
  private record(lastAction: string, result: string, error?: unknown): void {
    if (!this.sink) {
      this.pendingMessages = [];
      return;
    }
    const messages = this.pendingMessages;
    this.pendingMessages = [];
    const nearby = this.world.scan({
      min: { x: this.position.x - 6, y: this.position.y - 6, z: this.position.z - 6 },
      max: { x: this.position.x + 6, y: this.position.y + 6, z: this.position.z + 6 },
    });
    const obs: StructuredObservation = {
      timestamp: this.clock(),
      position: { ...this.position },
      dimension: this.dimension,
      health: this.health,
      hunger: this.hunger,
      inventory: this.inventorySummary(),
      equipped: this.equipped,
      nearbyBlocks: nearby.blocks,
      nearbyEntities: nearby.entities,
      lastAction,
      result,
      ...(this.activeTask ? { activeTask: this.activeTask } : {}),
      ...(error !== undefined ? { error: normalizeError(error) } : {}),
      ...(messages.length ? { messages } : {}),
    };
    this.sink(obs);
  }
}

function fmt(p: Position): string {
  return `${p.x},${p.y},${p.z}`;
}
