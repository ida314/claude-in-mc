/**
 * An in-memory voxel world for tests and dry-runs.
 *
 * The mock world is a sparse grid of block ids keyed by "x,y,z". It implements
 * {@link WorldView} so the {@link import("../safety/protectionService.js").ProtectionService}
 * adjacency/natural-tree heuristics work against it unchanged, and it gives the
 * {@link import("./mockContext.js").MockSkillContext} something concrete to
 * mutate without a Minecraft server.
 */

import type { Bounds, Position } from "../types/index.js";
import { blockMatchesType } from "../safety/blocks.js";
import type { BlockRef, WorldView } from "../safety/protectionService.js";

const key = (p: Position): string => `${p.x},${p.y},${p.z}`;
const parseKey = (k: string): Position => {
  const [x, y, z] = k.split(",").map(Number);
  return { x: x!, y: y!, z: z! };
};

export interface MockWorldOptions {
  /** Initial blocks: "x,y,z" → block id. */
  blocks?: Record<string, string>;
  /** Mock nearby entities: entity type → count. */
  entities?: Record<string, number>;
}

export class MockWorld implements WorldView {
  private readonly blocks = new Map<string, string>();
  private readonly entities: Record<string, number>;

  constructor(opts: MockWorldOptions = {}) {
    for (const [k, name] of Object.entries(opts.blocks ?? {})) {
      this.blocks.set(k, name);
    }
    this.entities = { ...(opts.entities ?? {}) };
  }

  /** {@link WorldView} — the block at a position, or null if air/unknown. */
  blockAt(pos: Position): BlockRef | null {
    const name = this.blocks.get(key(pos));
    return name ? { name, position: pos } : null;
  }

  /** Set (or overwrite) the block at a position. */
  setBlock(pos: Position, name: string): void {
    this.blocks.set(key(pos), name);
  }

  /** Remove the block at a position (becomes air). Returns the prior id. */
  removeBlock(pos: Position): string | null {
    const k = key(pos);
    const prior = this.blocks.get(k) ?? null;
    this.blocks.delete(k);
    return prior;
  }

  /**
   * Find blocks whose id matches `blockName` (by block family) within
   * Euclidean `radius` of `center`, nearest first, capped at `limit`.
   */
  findBlocks(
    blockName: string,
    center: Position,
    radius: number,
    limit: number,
  ): Position[] {
    const hits: Array<{ pos: Position; d2: number }> = [];
    const r2 = radius * radius;
    for (const [k, name] of this.blocks) {
      if (!blockMatchesType(name, blockName)) continue;
      const pos = parseKey(k);
      const dx = pos.x - center.x;
      const dy = pos.y - center.y;
      const dz = pos.z - center.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 <= r2) hits.push({ pos, d2 });
    }
    hits.sort((a, b) => a.d2 - b.d2);
    return hits.slice(0, Math.max(0, limit)).map((h) => h.pos);
  }

  /** Every (position, name) pair within an inclusive bounds. */
  blocksInBounds(bounds: Bounds): Array<{ position: Position; name: string }> {
    const { min, max } = bounds;
    const lo = {
      x: Math.min(min.x, max.x),
      y: Math.min(min.y, max.y),
      z: Math.min(min.z, max.z),
    };
    const hi = {
      x: Math.max(min.x, max.x),
      y: Math.max(min.y, max.y),
      z: Math.max(min.z, max.z),
    };
    const out: Array<{ position: Position; name: string }> = [];
    for (const [k, name] of this.blocks) {
      const p = parseKey(k);
      if (
        p.x >= lo.x && p.x <= hi.x &&
        p.y >= lo.y && p.y <= hi.y &&
        p.z >= lo.z && p.z <= hi.z
      ) {
        out.push({ position: p, name });
      }
    }
    return out;
  }

  /** Aggregate block ids within an inclusive bounds. */
  scan(bounds: Bounds): {
    blocks: Record<string, number>;
    entities: Record<string, number>;
  } {
    const { min, max } = bounds;
    const lo = {
      x: Math.min(min.x, max.x),
      y: Math.min(min.y, max.y),
      z: Math.min(min.z, max.z),
    };
    const hi = {
      x: Math.max(min.x, max.x),
      y: Math.max(min.y, max.y),
      z: Math.max(min.z, max.z),
    };
    const blocks: Record<string, number> = {};
    for (const [k, name] of this.blocks) {
      const p = parseKey(k);
      if (
        p.x >= lo.x && p.x <= hi.x &&
        p.y >= lo.y && p.y <= hi.y &&
        p.z >= lo.z && p.z <= hi.z
      ) {
        blocks[name] = (blocks[name] ?? 0) + 1;
      }
    }
    return { blocks, entities: { ...this.entities } };
  }
}
