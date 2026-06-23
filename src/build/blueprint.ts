/**
 * A simple, declarative blueprint abstraction.
 *
 * A {@link BlueprintSpec} describes a structure to build: metadata, bounding
 * dimensions, a block palette (short key → block id), and a list of placements
 * (a position + a palette key). From a spec the framework derives:
 *
 *  - {@link estimateMaterials}: how many of each block the build needs.
 *  - {@link buildOrder}: a simple bottom-up placement order (floors before walls
 *    before roof), so a placement never floats above an un-built support.
 *  - {@link blueprintBounds}: the cuboid the build occupies (for verification).
 *  - {@link toBlueprint}: the resolved {@link Blueprint} (concrete block list) the
 *    protection-gated {@link import("../skills/context.js").SkillContext.buildBlueprint}
 *    Safe API consumes.
 *  - {@link scanBlueprint}: a verification scan comparing the built world against
 *    the spec (present / missing / mismatched placements).
 *
 * The blueprint itself performs NO world mutation and bypasses NO safety: it
 * only produces the placement list that `buildBlueprint` then applies block by
 * block through the ProtectionService.
 */

import type { Bounds, Position } from "../types/index.js";
import { blockMatchesType, normalizeBlockName } from "../safety/blocks.js";
import type { WorldView } from "../safety/protectionService.js";
import type { Blueprint, BlueprintBlock } from "../skills/context.js";

/** Human-facing description of a blueprint. */
export interface BlueprintMetadata {
  name: string;
  description?: string;
  author?: string;
  tags?: string[];
}

/** One placement: put the block mapped by `key` at `position`. */
export interface PalettedPlacement {
  position: Position;
  /** A palette key (resolved via {@link BlueprintSpec.palette}). */
  key: string;
}

/** A declarative structure. Absolute positions; palette keys for blocks. */
export interface BlueprintSpec {
  metadata: BlueprintMetadata;
  /** Min corner the build extends from (informational/anchoring). */
  origin: Position;
  /** Bounding size of the structure (informational + verification fallback). */
  dimensions: { width: number; height: number; depth: number };
  /** Palette: short key → concrete block id (e.g. "W" → "oak_planks"). */
  palette: Record<string, string>;
  /** The blocks to place, by palette key. */
  placements: PalettedPlacement[];
}

/** Palette keys (and resolved values) that mean "leave empty / no block". */
const AIR_KEYS = new Set(["", "_", ".", " ", "air", "minecraft:air"]);

function isAir(value: string | undefined): boolean {
  return value === undefined || AIR_KEYS.has(value.trim().toLowerCase());
}

/** Resolve a placement's palette key to a concrete block id, or null for air. */
export function resolveKey(spec: BlueprintSpec, key: string): string | null {
  if (isAir(key)) return null;
  const mapped = spec.palette[key];
  if (mapped === undefined) {
    // Unknown key: treat the key itself as a literal block id (lenient), unless
    // it reads as air.
    return isAir(key) ? null : key;
  }
  return isAir(mapped) ? null : mapped;
}

/**
 * A simple, deterministic build order: ascending Y (lay each layer before the
 * one above it), then X, then Z for stable output. "Simple" by design — complex
 * dependency-aware ordering is a later concern.
 */
export function buildOrder(
  placements: readonly PalettedPlacement[],
): PalettedPlacement[] {
  return [...placements].sort((a, b) => {
    if (a.position.y !== b.position.y) return a.position.y - b.position.y;
    if (a.position.x !== b.position.x) return a.position.x - b.position.x;
    return a.position.z - b.position.z;
  });
}

/** Estimated materials: resolved block id → count (air placements excluded). */
export function estimateMaterials(spec: BlueprintSpec): Record<string, number> {
  const out: Record<string, number> = {};
  for (const placement of spec.placements) {
    const block = resolveKey(spec, placement.key);
    if (!block) continue;
    const id = normalizeBlockName(block);
    out[id] = (out[id] ?? 0) + 1;
  }
  return out;
}

/** Total non-air blocks the blueprint will place. */
export function blockCount(spec: BlueprintSpec): number {
  let n = 0;
  for (const p of spec.placements) if (resolveKey(spec, p.key)) n++;
  return n;
}

/**
 * The cuboid the structure occupies. Derived from the non-air placements; falls
 * back to origin + dimensions when there are none.
 */
export function blueprintBounds(spec: BlueprintSpec): Bounds {
  const solid = spec.placements.filter((p) => resolveKey(spec, p.key));
  if (solid.length === 0) {
    return {
      min: { ...spec.origin },
      max: {
        x: spec.origin.x + Math.max(0, spec.dimensions.width - 1),
        y: spec.origin.y + Math.max(0, spec.dimensions.height - 1),
        z: spec.origin.z + Math.max(0, spec.dimensions.depth - 1),
      },
    };
  }
  const xs = solid.map((p) => p.position.x);
  const ys = solid.map((p) => p.position.y);
  const zs = solid.map((p) => p.position.z);
  return {
    min: { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) },
    max: { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) },
  };
}

/**
 * Resolve a spec into the concrete {@link Blueprint} the `buildBlueprint` Safe
 * API consumes: a name + a build-ordered list of {position, blockName}, with
 * air placements dropped. Protection is applied later, per block, by the API.
 */
export function toBlueprint(spec: BlueprintSpec): Blueprint {
  const blocks: BlueprintBlock[] = [];
  for (const placement of buildOrder(spec.placements)) {
    const blockName = resolveKey(spec, placement.key);
    if (!blockName) continue;
    blocks.push({ position: placement.position, blockName });
  }
  return { name: spec.metadata.name, blocks };
}

/** One block the verification scan found wrong. */
export interface BlueprintMismatch {
  position: Position;
  expected: string;
  /** What was actually at the cell ("air" when empty/unloaded). */
  found: string;
}

/** Outcome of comparing a built world against a blueprint spec. */
export interface BlueprintScanResult {
  /** Non-air placements the blueprint expected. */
  expected: number;
  /** Placements whose block matches in-world (by block family). */
  present: number;
  /** Expected placements that are missing (air/unloaded in-world). */
  missing: BlueprintBlock[];
  /** Expected placements occupied by a different block. */
  mismatched: BlueprintMismatch[];
  /** 0..1 share of expected placements satisfied. */
  matchRatio: number;
  /** True when every expected placement matches. */
  complete: boolean;
}

/**
 * Verification scan: walk the spec's placements against the world and report
 * which are present, missing, or mismatched. Block identity is compared by
 * family (so "oak_planks" matches "minecraft:oak_planks"). Read-only.
 */
export function scanBlueprint(
  world: WorldView,
  spec: BlueprintSpec,
): BlueprintScanResult {
  let present = 0;
  const missing: BlueprintBlock[] = [];
  const mismatched: BlueprintMismatch[] = [];

  const solid = spec.placements
    .map((p) => ({ position: p.position, blockName: resolveKey(spec, p.key) }))
    .filter((p): p is BlueprintBlock => p.blockName !== null);

  for (const { position, blockName } of solid) {
    const block = world.blockAt(position);
    const found = block?.name ? normalizeBlockName(block.name) : null;
    if (!found) {
      missing.push({ position, blockName });
    } else if (blockMatchesType(found, blockName)) {
      present++;
    } else {
      mismatched.push({ position, expected: normalizeBlockName(blockName), found });
    }
  }

  const expected = solid.length;
  return {
    expected,
    present,
    missing,
    mismatched,
    matchRatio: expected > 0 ? present / expected : 1,
    complete: expected > 0 && present === expected,
  };
}

/**
 * Helper that authors a simple enclosed box-house spec: a floor, four walls
 * with a 2-tall doorway, a roof, a door, a light, and a utility block. Returns
 * a {@link BlueprintSpec} the caller resolves with {@link toBlueprint} and feeds
 * to the protection-gated `buildBlueprint` Safe API. Pure; mutates nothing.
 */
export function boxHouseBlueprint(opts: {
  origin: Position;
  width: number;
  depth: number;
  height: number;
  wallBlock?: string;
  floorBlock?: string;
  roofBlock?: string;
  doorBlock?: string;
  lightBlock?: string;
  utilityBlock?: string;
}): BlueprintSpec {
  const width = Math.max(3, opts.width);
  const depth = Math.max(3, opts.depth);
  const height = Math.max(3, opts.height);
  const wall = opts.wallBlock ?? "oak_planks";
  const palette: Record<string, string> = {
    F: opts.floorBlock ?? wall,
    W: wall,
    R: opts.roofBlock ?? wall,
    D: opts.doorBlock ?? "oak_door",
    L: opts.lightBlock ?? "torch",
    U: opts.utilityBlock ?? "crafting_table",
  };

  const { x: x0, y: y0, z: z0 } = opts.origin;
  const x1 = x0 + width - 1;
  const z1 = z0 + depth - 1;
  const y1 = y0 + height - 1;
  const doorX = x0 + ((width / 2) | 0);

  const placements: PalettedPlacement[] = [];
  // Floor + roof over the footprint.
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      placements.push({ position: { x, y: y0, z }, key: "F" });
      placements.push({ position: { x, y: y1, z }, key: "R" });
    }
  }
  // Perimeter walls, leaving a 2-tall doorway gap on the front wall.
  for (let y = y0 + 1; y < y1; y++) {
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        const perimeter = x === x0 || x === x1 || z === z0 || z === z1;
        if (!perimeter) continue;
        const isDoorway = x === doorX && z === z0 && (y === y0 + 1 || y === y0 + 2);
        if (isDoorway) continue;
        placements.push({ position: { x, y, z }, key: "W" });
      }
    }
  }
  // Door, a light, and a utility block inside.
  placements.push({ position: { x: doorX, y: y0 + 1, z: z0 }, key: "D" });
  placements.push({ position: { x: x0 + 1, y: y0 + 1, z: z0 + 1 }, key: "L" });
  placements.push({ position: { x: x1 - 1, y: y0 + 1, z: z1 - 1 }, key: "U" });

  return {
    metadata: {
      name: "simple_box_house",
      description: "A small enclosed starter house: walls, roof, door, light, utility block.",
      tags: ["shelter", "starter"],
    },
    origin: { ...opts.origin },
    dimensions: { width, height, depth },
    palette,
    placements,
  };
}
