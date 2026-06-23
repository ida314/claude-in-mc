/**
 * The real Mineflayer-backed {@link BotAdapter}.
 *
 * This is the ONLY module in the codebase that talks to Mineflayer. It lazily,
 * dynamically imports the optional `mineflayer`, `mineflayer-pathfinder`, and
 * `vec3` packages so the rest of the project typechecks, tests, and runs
 * (offline, mock-only) without them installed. Everything above this file deals
 * exclusively in the typed {@link BotAdapter} surface.
 *
 * The dynamic imports go through an indirection (`loadModule`) that the
 * typechecker does not resolve, deliberately confining all `any` to this
 * adapter. The exported {@link createMineflayerSession} performs connect/spawn,
 * installs the safe (no-dig) pathfinder movement profile, and hands back a
 * {@link BotSession} the lifecycle manager wires events onto.
 */

import type { Logger } from "../logger/index.js";
import type { Bounds, Dimension, Position } from "../types/index.js";
import { blockMatchesType, normalizeBlockName } from "../safety/blocks.js";
import type { BlockRef } from "../safety/protectionService.js";
import {
  type AdapterItem,
  type BotAdapter,
  type BotConnectionOptions,
} from "./botTypes.js";
import { configureSafeMovements } from "./movements.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A connected session: the typed adapter plus lifecycle hooks for the manager. */
export interface BotSession {
  adapter: BotAdapter;
  /** Fires once the bot has spawned and the adapter is usable. */
  onReady(cb: () => void): void;
  /** Fires when the connection closes (end/kicked/fatal error) with a reason. */
  onClose(cb: (reason: string) => void): void;
  /** Disconnect and tear down. */
  quit(reason?: string): void;
}

/** Builds a connected {@link BotSession}. Injectable so tests avoid Mineflayer. */
export type BotSessionFactory = (
  options: BotConnectionOptions,
  logger: Logger,
) => Promise<BotSession>;

/**
 * Import an optional dependency without the typechecker resolving its specifier.
 * Returns the module namespace as `any`; callers narrow what they use.
 */
const loadModule: (specifier: string) => Promise<any> = new Function(
  "s",
  "return import(s);",
) as (specifier: string) => Promise<any>;

/** Resolve the vec3 factory across its CJS/ESM export shapes into `(x,y,z)=>Vec3`. */
function resolveVec3(mod: any): (x: number, y: number, z: number) => any {
  const factory = typeof mod === "function" ? mod : (mod?.default ?? mod?.Vec3);
  return (x, y, z) => factory(x, y, z);
}

/** Map Minecraft's dimension ids onto our three-value {@link Dimension}. */
function toDimension(raw: unknown): Dimension {
  const s = normalizeBlockName(String(raw ?? "overworld"));
  if (s.includes("nether")) return "nether";
  if (s.includes("end")) return "end";
  return "overworld";
}

/** Wraps a spawned Mineflayer bot in the typed {@link BotAdapter} surface. */
export class MineflayerAdapter implements BotAdapter {
  constructor(
    private readonly bot: any,
    private readonly goals: any,
    private readonly vec: (x: number, y: number, z: number) => any,
    private readonly logger: Logger,
  ) {}

  get username(): string {
    return String(this.bot.username ?? "Agent");
  }

  getPosition(): Position {
    const p = this.bot.entity?.position ?? { x: 0, y: 0, z: 0 };
    return { x: p.x, y: p.y, z: p.z };
  }
  getHealth(): number {
    return typeof this.bot.health === "number" ? this.bot.health : 20;
  }
  getFood(): number {
    return typeof this.bot.food === "number" ? this.bot.food : 20;
  }
  getDimension(): Dimension {
    return toDimension(this.bot.game?.dimension);
  }

  listItems(): AdapterItem[] {
    const items: any[] = this.bot.inventory?.items?.() ?? [];
    return items.map((i) => ({ name: String(i.name), count: Number(i.count) }));
  }
  inventorySlots(): { used: number; total: number } {
    const items: any[] = this.bot.inventory?.items?.() ?? [];
    // Main inventory + hotbar is 36 usable stacks in vanilla.
    return { used: items.length, total: 36 };
  }

  blockAt(pos: Position): BlockRef | null {
    const block = this.bot.blockAt(this.vec(pos.x, pos.y, pos.z));
    if (!block || !block.name || block.name === "air") return null;
    return { name: String(block.name), position: pos };
  }

  findBlocks(blockName: string, maxDistance: number, count: number): Position[] {
    const matching = (block: any): boolean =>
      !!block && typeof block.name === "string" && blockMatchesType(block.name, blockName);
    const found: any[] = this.bot.findBlocks({
      matching,
      maxDistance: Math.max(1, Math.floor(maxDistance)),
      count: Math.max(1, Math.floor(count)),
    });
    return found.map((v) => ({ x: v.x, y: v.y, z: v.z }));
  }

  scan(bounds: Bounds): {
    blocks: Record<string, number>;
    entities: Record<string, number>;
  } {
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
    const blocks: Record<string, number> = {};
    const cap = 32_768; // guard against scanning an enormous cuboid
    let seen = 0;
    for (let x = lo.x; x <= hi.x && seen < cap; x++) {
      for (let y = lo.y; y <= hi.y && seen < cap; y++) {
        for (let z = lo.z; z <= hi.z && seen < cap; z++) {
          seen++;
          const b = this.bot.blockAt(this.vec(x, y, z));
          if (b && b.name && b.name !== "air") {
            blocks[b.name] = (blocks[b.name] ?? 0) + 1;
          }
        }
      }
    }
    const entities: Record<string, number> = {};
    for (const id of Object.keys(this.bot.entities ?? {})) {
      const e = this.bot.entities[id];
      const name = String(e?.name ?? e?.kind ?? e?.type ?? "entity");
      entities[name] = (entities[name] ?? 0) + 1;
    }
    return { blocks, entities };
  }

  async navigateNear(pos: Position, range = 1): Promise<void> {
    const goal = new this.goals.GoalNear(pos.x, pos.y, pos.z, Math.max(0, range));
    await this.bot.pathfinder.goto(goal);
  }

  async digBlock(pos: Position): Promise<void> {
    const block = this.bot.blockAt(this.vec(pos.x, pos.y, pos.z));
    if (!block || block.name === "air") {
      throw new Error(`no block to dig at ${pos.x},${pos.y},${pos.z}`);
    }
    await this.bot.dig(block);
    // Best-effort drop collection: nudge onto the now-empty cell so the dropped
    // item is picked up. Failure to collect is non-fatal (verifier counts items).
    try {
      await this.navigateNear(pos, 0);
    } catch {
      /* the drop may still be auto-collected; ignore navigation misses */
    }
  }

  async placeBlock(pos: Position, blockName: string): Promise<void> {
    const item = (this.bot.inventory?.items?.() ?? []).find(
      (i: any) => normalizeBlockName(i.name) === normalizeBlockName(blockName),
    );
    if (!item) throw new Error(`no ${blockName} in inventory to place`);
    await this.bot.equip(item, "hand");

    // Find a solid neighbor to place against and the face pointing at `pos`.
    const faces: Position[] = [
      { x: 0, y: -1, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: -1, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 0, y: 0, z: -1 },
      { x: 0, y: 0, z: 1 },
    ];
    for (const f of faces) {
      const refPos = { x: pos.x - f.x, y: pos.y - f.y, z: pos.z - f.z };
      const ref = this.bot.blockAt(this.vec(refPos.x, refPos.y, refPos.z));
      if (ref && ref.name && ref.name !== "air") {
        await this.bot.placeBlock(ref, this.vec(f.x, f.y, f.z));
        return;
      }
    }
    throw new Error(`no adjacent surface to place ${blockName} against at ${pos.x},${pos.y},${pos.z}`);
  }

  async equipBestToolFor(blockName: string): Promise<string | null> {
    const items: any[] = this.bot.inventory?.items?.() ?? [];
    const family = pickToolFamily(blockName);
    const RANK: Record<string, number> = {
      netherite: 6, diamond: 5, iron: 4, stone: 3, golden: 2, gold: 2, wooden: 1, wood: 1,
    };
    let best: any = null;
    let bestRank = -1;
    for (const item of items) {
      const name = normalizeBlockName(item.name);
      if (!name.endsWith(`_${family}`) && name !== family) continue;
      const material = name.split("_")[0] ?? "";
      const rank = RANK[material] ?? 0;
      if (rank > bestRank) {
        bestRank = rank;
        best = item;
      }
    }
    if (!best) return null;
    await this.bot.equip(best, "hand");
    return String(best.name);
  }

  async craft(itemName: string, count: number): Promise<void> {
    const registry = this.bot.registry;
    const def = registry?.itemsByName?.[normalizeBlockName(itemName)];
    if (!def) throw new Error(`unknown item "${itemName}" (no recipe)`);
    const table = this.bot.findBlock?.({
      matching: (b: any) => b && blockMatchesType(b.name, "crafting_table"),
      maxDistance: 4,
    });
    const recipes = this.bot.recipesFor(def.id, null, count, table ?? null) ?? [];
    if (recipes.length === 0) {
      throw new Error(`no recipe available for ${itemName}`);
    }
    if (table) await this.navigateNear({ x: table.position.x, y: table.position.y, z: table.position.z }, 3);
    await this.bot.craft(recipes[0], count, table ?? undefined);
  }

  async smelt(itemName: string, count: number): Promise<void> {
    const furnaceBlock = this.bot.findBlock?.({
      matching: (b: any) => b && blockMatchesType(b.name, "furnace"),
      maxDistance: 6,
    });
    if (!furnaceBlock) throw new Error(`no furnace nearby to smelt ${itemName}`);
    await this.navigateNear(
      { x: furnaceBlock.position.x, y: furnaceBlock.position.y, z: furnaceBlock.position.z },
      3,
    );
    const furnace = await this.bot.openFurnace(furnaceBlock);
    try {
      const registry = this.bot.registry;
      const fuel = (this.bot.inventory?.items?.() ?? []).find((i: any) =>
        ["coal", "charcoal", "oak_planks", "stick"].includes(normalizeBlockName(i.name)),
      );
      if (fuel) await furnace.putFuel(fuel.type, null, 1);
      const inputName = guessSmeltInput(itemName);
      const inputDef = registry?.itemsByName?.[inputName];
      if (!inputDef) throw new Error(`unknown smelt input for ${itemName} (no recipe)`);
      await furnace.putInput(inputDef.id, null, count);
      // Wait, best-effort, for output to appear.
      await new Promise((r) => setTimeout(r, 200 * count));
    } finally {
      furnace.close();
    }
  }

  async chat(message: string): Promise<void> {
    this.bot.chat(message);
    return Promise.resolve();
  }

  quit(reason?: string): void {
    try {
      this.bot.quit(reason ?? "agent shutdown");
    } catch (err) {
      this.logger.warn(`bot.quit threw: ${(err as Error).message}`);
    }
  }
}

/** Best-effort tool family for a block (pickaxe/axe/shovel). */
function pickToolFamily(blockName: string): string {
  const n = normalizeBlockName(blockName);
  if (/log|wood|planks|stem|hyphae/.test(n)) return "axe";
  if (/dirt|sand|gravel|grass|clay|soul/.test(n)) return "shovel";
  return "pickaxe";
}

/** Crude smelt-input guess (ingots smelt from their ore/raw form). */
function guessSmeltInput(output: string): string {
  const n = normalizeBlockName(output);
  if (n === "iron_ingot") return "raw_iron";
  if (n === "gold_ingot") return "raw_gold";
  if (n === "copper_ingot") return "raw_copper";
  if (n === "glass") return "sand";
  if (n === "charcoal") return "oak_log";
  return n; // fall back to same id (e.g. food)
}

/**
 * Connect to a server, wait for spawn, install the safe (no-dig) pathfinder
 * profile, and return a usable {@link BotSession}. The returned promise resolves
 * once the bot has spawned; it rejects if a fatal error occurs before spawn.
 */
export const createMineflayerSession: BotSessionFactory = async (options, logger) => {
  const mineflayer = await loadModule("mineflayer");
  const pathfinderMod = await loadModule("mineflayer-pathfinder");
  const vec = resolveVec3(await loadModule("vec3"));

  const createBot = mineflayer.createBot ?? mineflayer.default?.createBot;
  const bot: any = createBot({
    host: options.host,
    port: options.port,
    username: options.username,
    auth: options.auth,
    ...(options.version ? { version: options.version } : {}),
  });

  bot.loadPlugin(pathfinderMod.pathfinder);

  const readyCbs: Array<() => void> = [];
  const closeCbs: Array<(reason: string) => void> = [];
  let closed = false;
  const fireClose = (reason: string): void => {
    if (closed) return;
    closed = true;
    for (const cb of closeCbs) cb(reason);
  };

  bot.on("error", (err: Error) => {
    logger.error(`bot error: ${err.message}`);
    fireClose(`error: ${err.message}`);
  });
  bot.on("kicked", (reason: unknown) => {
    logger.warn(`bot kicked: ${typeof reason === "string" ? reason : JSON.stringify(reason)}`);
    fireClose("kicked");
  });
  bot.on("end", (reason: unknown) => {
    logger.info(`bot connection ended: ${String(reason)}`);
    fireClose(`end: ${String(reason)}`);
  });

  return new Promise<BotSession>((resolve, reject) => {
    const onSpawnError = (err: Error): void => reject(err);
    bot.once("error", onSpawnError);
    bot.once("spawn", () => {
      bot.removeListener("error", onSpawnError);
      // Install the no-grief movement profile before any navigation can run.
      const movements = new pathfinderMod.Movements(bot);
      configureSafeMovements(movements);
      bot.pathfinder.setMovements(movements);
      logger.info(`bot spawned as ${bot.username}; safe pathfinder movements installed (no digging).`);

      const adapter = new MineflayerAdapter(bot, pathfinderMod.goals, vec, logger);
      for (const cb of readyCbs) cb();
      resolve({
        adapter,
        onReady: (cb) => readyCbs.push(cb),
        onClose: (cb) => closeCbs.push(cb),
        quit: (reason) => {
          try {
            bot.quit(reason ?? "agent shutdown");
          } catch {
            /* ignore */
          }
        },
      });
    });
  });
};
