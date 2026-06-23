/**
 * The typed boundary between the agent and Mineflayer.
 *
 * NOTHING above this layer ever touches a raw Mineflayer `bot`. The agent, the
 * Safe Skill API, and (crucially) any generated skill only ever see the small,
 * deterministic {@link BotAdapter} surface defined here. The real adapter
 * ({@link import("./mineflayerAdapter.js")}) is the ONLY module that imports
 * Mineflayer; tests substitute a fake adapter implementing the same interface.
 *
 * This is what enforces "the LLM may not issue arbitrary Mineflayer calls": the
 * model proposes code against {@link import("../skills/context.js").SkillContext},
 * the live context implements that API in terms of these typed primitives, and
 * every destructive primitive is gated by the ProtectionService before it runs.
 */

import type { Config } from "../config/index.js";
import type {
  Bounds,
  Dimension,
  InventorySummary,
  Position,
} from "../types/index.js";
import type { BlockRef, WorldView } from "../safety/protectionService.js";

/** A block as the adapter reports it: an id and where it is. */
export interface AdapterBlock {
  name: string;
  position: Position;
}

/** A stack in the bot's inventory, flattened to id + count. */
export interface AdapterItem {
  name: string;
  count: number;
}

/** Connection parameters derived from config; no secrets are logged. */
export interface BotConnectionOptions {
  host: string;
  port: number;
  username: string;
  auth: "offline" | "microsoft";
  /** Optional explicit protocol version (otherwise auto-negotiated). */
  version?: string;
}

/**
 * The minimal, deterministic, typed surface the live executor needs from a bot.
 * Read methods are synchronous snapshots; action methods are async because they
 * perform real, time-consuming world changes. Destructive primitives
 * (`digBlock`, `placeBlock`) assume the caller has ALREADY cleared the action
 * with the ProtectionService — the adapter does not re-check.
 */
export interface BotAdapter extends WorldView {
  readonly username: string;

  // --- perception (synchronous snapshots) ---------------------------------
  getPosition(): Position;
  getHealth(): number;
  getFood(): number;
  getDimension(): Dimension;
  listItems(): AdapterItem[];
  inventorySlots(): { used: number; total: number };
  /** {@link WorldView}: the block at a position, or null if air/unloaded. */
  blockAt(pos: Position): BlockRef | null;
  /** Find up to `count` blocks of `blockName`'s family within `maxDistance`. */
  findBlocks(blockName: string, maxDistance: number, count: number): Position[];
  /** Aggregate block/entity counts within an inclusive bounds. */
  scan(bounds: Bounds): {
    blocks: Record<string, number>;
    entities: Record<string, number>;
  };

  // --- movement (safe-by-default: never digs/places to make a path) --------
  /**
   * Walk to within `range` of `pos` using the safe movement profile (no
   * block-breaking, no door-opening, no scaffolding). Rejects if the target is
   * not reachable WITHOUT breaking blocks — callers must treat that as a
   * pathfinding failure, never as a reason to dig.
   */
  navigateNear(pos: Position, range?: number): Promise<void>;

  // --- destructive primitives (caller must pre-clear with ProtectionService)
  digBlock(pos: Position): Promise<void>;
  placeBlock(pos: Position, blockName: string): Promise<void>;

  // --- inventory / crafting -----------------------------------------------
  /** Equip the best owned tool for breaking `blockName`; returns its id or null. */
  equipBestToolFor(blockName: string): Promise<string | null>;
  /** Craft `count` of `itemName`. Rejects if no recipe is known. */
  craft(itemName: string, count: number): Promise<void>;
  /** Smelt `count` of `itemName` in a nearby furnace. Best-effort. */
  smelt(itemName: string, count: number): Promise<void>;

  // --- IO / control --------------------------------------------------------
  chat(message: string): Promise<void>;

  // --- lifecycle -----------------------------------------------------------
  quit(reason?: string): void;
}

/** Map our config to bot connection options. Pure; no IO, no logging. */
export function connectionOptionsFromConfig(config: Config): BotConnectionOptions {
  return {
    host: config.minecraft.host,
    port: config.minecraft.port,
    username: config.minecraft.username,
    auth: config.minecraft.auth,
  };
}

/**
 * Collapse a list of inventory stacks into the de-duplicated
 * {@link InventorySummary} the Safe API and verifiers consume: counts summed
 * per id, `usedSlots` = number of stacks, `totalSlots` = capacity.
 *
 * Pure and adapter-agnostic, so it is unit-tested directly.
 */
export function toInventorySummary(
  items: readonly AdapterItem[],
  slots: { used: number; total: number },
): InventorySummary {
  const merged: Record<string, number> = {};
  for (const { name, count } of items) {
    if (!name || count <= 0) continue;
    merged[name] = (merged[name] ?? 0) + count;
  }
  return {
    items: merged,
    usedSlots: slots.used,
    totalSlots: slots.total,
  };
}
