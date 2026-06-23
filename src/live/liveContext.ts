/**
 * The live {@link SkillContext}: the Safe Skill API backed by a real bot.
 *
 * This is the production counterpart to {@link import("../skills/mockContext.js").MockSkillContext}.
 * It implements the exact same restricted API against a {@link BotAdapter}, and
 * upholds the same non-negotiable guarantee: EVERY world-mutating method routes
 * through the {@link ProtectionService} BEFORE it touches the world, and fails
 * closed when safety is uncertain. A generated skill running here still only
 * ever sees the typed {@link SkillContext}; it can neither reach the adapter nor
 * the bot, and it cannot opt out of protection.
 *
 * Crafting verifies item counts before and after and normalizes failures.
 * Gathering filters every candidate through the same natural-tree/adjacency
 * safeguards the mock uses, so the live bot never dismantles a player build.
 */

import type {
  Bounds,
  Dimension,
  InventorySummary,
  Position,
} from "../types/index.js";
import { isWoodLike, normalizeBlockName } from "../safety/blocks.js";
import type { ActionContext, WorldView } from "../safety/protectionService.js";
import {
  ProtectionService,
  selectHarvestableLogs,
  type LogCandidate,
} from "../safety/protectionService.js";
import {
  ActionError,
  ProtectionViolationError,
  normalizeError,
} from "../skills/errors.js";
import type { StructuredObservation } from "../skills/observations.js";
import type {
  Blueprint,
  BuildResult,
  ClearResult,
  ExecutionContext,
  GatherResult,
  ScanResult,
  SkippedBlock,
  WaitCondition,
} from "../skills/context.js";
import { toInventorySummary, type BotAdapter } from "./botTypes.js";

export interface LiveContextOptions {
  adapter: BotAdapter;
  protection: ProtectionService;
  /** Default search radius for gather/find. Default 32. */
  searchRadius?: number;
  /** Sink for structured observations (e.g. runObservationSink(runId)). */
  observationSink?: (obs: StructuredObservation) => void;
  goalId?: string;
  subgoalId?: string;
  activeTask?: string;
  /** Injectable clock (timestamps + waitFor budget). Default Date.now. */
  clock?: () => number;
  /** Hard cap on cells clearArea will enumerate. Default 8192. */
  maxClearVolume?: number;
}

export class LiveSkillContext implements ExecutionContext {
  private readonly adapter: BotAdapter;
  private readonly protection: ProtectionService;
  private readonly searchRadius: number;
  private readonly sink: ((obs: StructuredObservation) => void) | undefined;
  private readonly goalId: string | undefined;
  private readonly subgoalId: string | undefined;
  private readonly activeTask: string | undefined;
  private readonly clock: () => number;
  private readonly maxClearVolume: number;

  private equipped: string | null = null;
  private pendingMessages: string[] = [];
  readonly chatLog: string[] = [];

  constructor(opts: LiveContextOptions) {
    this.adapter = opts.adapter;
    this.protection = opts.protection;
    this.searchRadius = opts.searchRadius ?? 32;
    this.sink = opts.observationSink;
    this.goalId = opts.goalId;
    this.subgoalId = opts.subgoalId;
    this.activeTask = opts.activeTask;
    this.clock = opts.clock ?? Date.now;
    this.maxClearVolume = opts.maxClearVolume ?? 8192;
  }

  /** {@link ExecutionContext}: read-only world access for the verifier. */
  get world(): WorldView {
    return this.adapter;
  }

  // --- perception ----------------------------------------------------------

  async getInventory(): Promise<InventorySummary> {
    return toInventorySummary(this.adapter.listItems(), this.adapter.inventorySlots());
  }
  async getPosition(): Promise<Position> {
    return { ...this.adapter.getPosition() };
  }
  async getHealth(): Promise<number> {
    return this.adapter.getHealth();
  }
  async getHunger(): Promise<number> {
    return this.adapter.getFood();
  }
  async getDimension(): Promise<Dimension> {
    return this.adapter.getDimension();
  }

  async findNearbyBlocks(
    blockName: string,
    radius: number,
    limit: number,
  ): Promise<Position[]> {
    return this.adapter.findBlocks(blockName, radius, limit);
  }

  async scanArea(bounds: Bounds): Promise<ScanResult> {
    const { blocks, entities } = this.adapter.scan(bounds);
    return { bounds, blocks, entities };
  }

  // --- movement (safe pathing: fails rather than digging) ------------------

  async navigateTo(position: Position): Promise<void> {
    try {
      await this.adapter.navigateNear(position);
    } catch (err) {
      const e = new ActionError(
        "PATHFINDING_FAILED",
        `Could not reach ${fmt(position)} without breaking blocks: ${(err as Error).message}`,
        { action: "navigateTo", worldState: { target: position } },
      );
      this.record("navigateTo", "unreachable on a safe path", e);
      throw e;
    }
    this.record("navigateTo", `moved near ${fmt(position)}`);
  }

  // --- world mutation (ALWAYS protection-checked, fail-closed) -------------

  async gatherBlock(blockName: string, count: number): Promise<GatherResult> {
    const candidatesPos = this.adapter.findBlocks(
      blockName,
      this.searchRadius,
      Math.max(count * 8, 32),
    );

    if (candidatesPos.length === 0) {
      const err = new ActionError(
        "BLOCK_NOT_FOUND",
        `No ${blockName} found within ${this.searchRadius} blocks.`,
        { action: `gatherBlock ${blockName}`, worldState: { position: this.adapter.getPosition() } },
      );
      this.record(`gatherBlock ${blockName} x${count}`, "no candidates in range", err);
      throw err;
    }

    const candidates: LogCandidate[] = candidatesPos.map((pos) => ({
      position: pos,
      name: this.adapter.blockAt(pos)?.name ?? blockName,
    }));

    const skipped: SkippedBlock[] = [];
    let harvestable: LogCandidate[] = [];
    let suggestion: string | undefined;

    if (isWoodLike(blockName)) {
      // Wood uses the natural-tree + base-adjacency safeguards.
      const selection = selectHarvestableLogs(
        this.protection,
        candidates,
        this.adapter,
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
          skipped.push({ position: c.position, blockName: c.name, reason: decision.reason });
      }
      if (harvestable.length === 0) {
        suggestion = `No safe ${blockName} nearby (all candidates are protected). Explore farther before harvesting.`;
      }
    }

    const positions: Position[] = [];
    for (const c of harvestable) {
      if (positions.length >= count) break;
      // Approach on a safe path; if we cannot reach it without digging, skip it
      // rather than tunnel toward it.
      try {
        await this.adapter.navigateNear(c.position);
      } catch (err) {
        skipped.push({
          position: c.position,
          blockName: c.name,
          reason: `unreachable on a safe path: ${(err as Error).message}`,
        });
        continue;
      }
      await this.adapter.equipBestToolFor(c.name);
      this.equipped = c.name;
      await this.adapter.digBlock(c.position);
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
    const lo = {
      x: Math.min(bounds.min.x, bounds.max.x),
      y: Math.min(bounds.min.y, bounds.max.y),
      z: Math.min(bounds.min.z, bounds.max.z),
    };
    const hi = {
      x: Math.max(bounds.min.x, bounds.max.x),
      y: Math.max(bounds.min.y, bounds.max.y),
      z: Math.max(bounds.min.z, bounds.max.z),
    };
    const volume = (hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1);
    if (volume > this.maxClearVolume) {
      throw new ActionError(
        "RUNTIME_EXCEPTION",
        `clearArea volume ${volume} exceeds the safety cap of ${this.maxClearVolume} cells; clear a smaller region.`,
        { action: "clearArea" },
      );
    }

    const cleared: Position[] = [];
    const skipped: SkippedBlock[] = [];
    for (let x = lo.x; x <= hi.x; x++) {
      for (let y = lo.y; y <= hi.y; y++) {
        for (let z = lo.z; z <= hi.z; z++) {
          const pos = { x, y, z };
          const block = this.adapter.blockAt(pos);
          if (!block?.name) continue; // air/unloaded
          const decision = this.protection.canBreakBlock(
            { name: block.name, position: pos },
            this.actionCtx("clearArea"),
          );
          if (!decision.allowed) {
            skipped.push({ position: pos, blockName: block.name, reason: decision.reason });
            continue;
          }
          try {
            await this.adapter.navigateNear(pos);
          } catch (err) {
            skipped.push({
              position: pos,
              blockName: block.name,
              reason: `unreachable on a safe path: ${(err as Error).message}`,
            });
            continue;
          }
          await this.adapter.digBlock(pos);
          cleared.push(pos);
        }
      }
    }

    this.record("clearArea", `cleared ${cleared.length}, skipped ${skipped.length} protected`);
    return { cleared, skipped };
  }

  async craftItem(itemName: string, count: number): Promise<void> {
    const before = this.countItem(itemName);
    try {
      await this.adapter.craft(itemName, count);
    } catch (err) {
      // Preserve a typed code if the adapter threw one; otherwise classify.
      if (err instanceof ActionError) {
        this.record(`craftItem ${itemName} x${count}`, "craft failed", err);
        throw err;
      }
      const e = normalizeCraftError(err, itemName, count);
      this.record(`craftItem ${itemName} x${count}`, "craft failed", e);
      throw e;
    }
    const gained = this.countItem(itemName) - before;
    if (gained < count) {
      const e = new ActionError(
        "CRAFTING_FAILED",
        `Crafting ${itemName} produced ${gained}/${count} (missing ingredients or no crafting surface?).`,
        { action: `craftItem ${itemName}`, worldState: { gained, requested: count } },
      );
      this.record(`craftItem ${itemName} x${count}`, "post-craft count short", e);
      throw e;
    }
    this.record(`craftItem ${itemName} x${count}`, `crafted ${gained}`);
  }

  async smeltItem(itemName: string, count: number): Promise<void> {
    const before = this.countItem(itemName);
    try {
      await this.adapter.smelt(itemName, count);
    } catch (err) {
      if (err instanceof ActionError) {
        this.record(`smeltItem ${itemName} x${count}`, "smelt failed", err);
        throw err;
      }
      const e = normalizeCraftError(err, itemName, count);
      this.record(`smeltItem ${itemName} x${count}`, "smelt failed", e);
      throw e;
    }
    const gained = this.countItem(itemName) - before;
    if (gained < count) {
      const e = new ActionError(
        "CRAFTING_FAILED",
        `Smelting ${itemName} produced ${gained}/${count} (missing fuel/input or no furnace?).`,
        { action: `smeltItem ${itemName}`, worldState: { gained, requested: count } },
      );
      this.record(`smeltItem ${itemName} x${count}`, "post-smelt count short", e);
      throw e;
    }
    this.record(`smeltItem ${itemName} x${count}`, `smelted ${gained}`);
  }

  async equipBestTool(blockName: string): Promise<void> {
    const equipped = await this.adapter.equipBestToolFor(blockName);
    this.equipped = equipped;
    this.record(`equipBestTool ${blockName}`, equipped ? `equipped ${equipped}` : "no tool available");
  }

  async placeBlock(blockName: string, position: Position): Promise<void> {
    // Replacing an existing block requires a break check first; fail closed if
    // the existing block is protected.
    const existing = this.adapter.blockAt(position);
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

    try {
      await this.adapter.navigateNear(position);
    } catch (err) {
      throw new ActionError(
        "PATHFINDING_FAILED",
        `Could not reach a spot to place ${blockName} at ${fmt(position)}: ${(err as Error).message}`,
        { action: `placeBlock ${blockName}`, worldState: { target: position } },
      );
    }
    await this.adapter.placeBlock(position, blockName);
    this.record(`placeBlock ${blockName}`, `placed at ${fmt(position)}`);
  }

  async buildBlueprint(blueprint: Blueprint): Promise<BuildResult> {
    const placed: Position[] = [];
    const skippedProtected: SkippedBlock[] = [];

    for (const { position, blockName } of blueprint.blocks) {
      const existing = this.adapter.blockAt(position);
      if (existing?.name) {
        const breakDecision = this.protection.canBreakBlock(
          { name: existing.name, position },
          this.actionCtx("buildBlueprint clear"),
        );
        if (!breakDecision.allowed) {
          skippedProtected.push({ position, blockName: existing.name, reason: breakDecision.reason });
          continue;
        }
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

      try {
        await this.adapter.navigateNear(position);
      } catch {
        skippedProtected.push({ position, blockName, reason: "unreachable on a safe path" });
        continue;
      }
      if (existing?.name) await this.adapter.digBlock(position);
      await this.adapter.placeBlock(position, blockName);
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
        const err = new ActionError("TIMEOUT", `Condition not met within ${timeoutMs}ms.`, {
          action: "waitFor",
        });
        this.record("waitFor", "timed out", err);
        throw err;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async say(message: string): Promise<void> {
    await this.adapter.chat(message);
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
      dimension: this.adapter.getDimension(),
      action,
      view: this.adapter,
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

  private countItem(name: string): number {
    let total = 0;
    const wanted = normalizeBlockName(name);
    for (const item of this.adapter.listItems()) {
      if (normalizeBlockName(item.name) === wanted) total += item.count;
    }
    return total;
  }

  /** Build and emit a structured observation for the action just taken. */
  private record(lastAction: string, result: string, error?: unknown): void {
    if (!this.sink) {
      this.pendingMessages = [];
      return;
    }
    const messages = this.pendingMessages;
    this.pendingMessages = [];
    const position = this.adapter.getPosition();
    const nearby = this.adapter.scan({
      min: { x: position.x - 6, y: position.y - 6, z: position.z - 6 },
      max: { x: position.x + 6, y: position.y + 6, z: position.z + 6 },
    });
    const obs: StructuredObservation = {
      timestamp: this.clock(),
      position: { ...position },
      dimension: this.adapter.getDimension(),
      health: this.adapter.getHealth(),
      hunger: this.adapter.getFood(),
      inventory: toInventorySummary(this.adapter.listItems(), this.adapter.inventorySlots()),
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

/** Classify a raw craft/smelt failure into a normalized error. */
function normalizeCraftError(err: unknown, itemName: string, count: number): ActionError {
  const message = err instanceof Error ? err.message : String(err);
  const code = /recipe/i.test(message) ? "RECIPE_MISSING" : "CRAFTING_FAILED";
  return new ActionError(code, `Failed to craft ${count} ${itemName}: ${message}`, {
    action: `craftItem ${itemName}`,
  });
}

function fmt(p: Position): string {
  return `${p.x},${p.y},${p.z}`;
}
