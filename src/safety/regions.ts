/**
 * Protected-region model and persistence.
 *
 * A protected region is an axis-aligned cuboid in a dimension that the agent
 * must not damage or build into. Regions are stored in
 * `data/config/protected-regions.json` (git-ignored, because base coordinates
 * are sensitive). The shipped `protected-regions.example.json` documents the
 * format. If the file is absent, protection still applies to the built-in
 * protected block types — the framework fails safe, not open.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";

import type { Bounds, Dimension, Position } from "../types/index.js";
import { DATA_DIRS } from "../storage/paths.js";

/** A user-defined region the agent must not damage or build into. */
export interface ProtectedRegion {
  name: string;
  dimension: Dimension;
  /** Inclusive minimum corner (normalized so min <= max on every axis). */
  min: Position;
  /** Inclusive maximum corner. */
  max: Position;
  tags?: string[];
  notes?: string;
}

/** The on-disk shape of `protected-regions.json`. */
export interface RegionConfig {
  regions: ProtectedRegion[];
  /** Optional override/extension of the built-in protected block types. */
  protectedBlockTypes?: string[];
}

const PositionSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

export const ProtectedRegionSchema = z.object({
  name: z.string().min(1),
  dimension: z.enum(["overworld", "nether", "end"]),
  min: PositionSchema,
  max: PositionSchema,
  tags: z.array(z.string()).optional(),
  notes: z.string().optional(),
});

export const RegionConfigSchema = z.object({
  regions: z.array(ProtectedRegionSchema).default([]),
  protectedBlockTypes: z.array(z.string()).optional(),
});

/** Absolute path to the live (git-ignored) region config. */
export function regionConfigPath(): string {
  return `${DATA_DIRS.config}/protected-regions.json`;
}

/** Order a cuboid's corners so min <= max on every axis. */
export function normalizeRegion(region: ProtectedRegion): ProtectedRegion {
  const min: Position = {
    x: Math.min(region.min.x, region.max.x),
    y: Math.min(region.min.y, region.max.y),
    z: Math.min(region.min.z, region.max.z),
  };
  const max: Position = {
    x: Math.max(region.min.x, region.max.x),
    y: Math.max(region.min.y, region.max.y),
    z: Math.max(region.min.z, region.max.z),
  };
  return { ...region, min, max };
}

/** True if `pos` lies within the region's inclusive cuboid (any dimension). */
export function regionContains(region: ProtectedRegion, pos: Position): boolean {
  const r = normalizeRegion(region);
  return (
    pos.x >= r.min.x &&
    pos.x <= r.max.x &&
    pos.y >= r.min.y &&
    pos.y <= r.max.y &&
    pos.z >= r.min.z &&
    pos.z <= r.max.z
  );
}

/**
 * True if an axis-aligned cuboid `bounds` overlaps the region's cuboid (corners
 * in any order). Inclusive on every axis. Used to check whether a coordinate-
 * bounded task (e.g. a Baritone #mine area) intersects a protected region.
 */
export function regionOverlapsBounds(region: ProtectedRegion, bounds: Bounds): boolean {
  const r = normalizeRegion(region);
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
  return (
    lo.x <= r.max.x && hi.x >= r.min.x &&
    lo.y <= r.max.y && hi.y >= r.min.y &&
    lo.z <= r.max.z && hi.z >= r.min.z
  );
}

/** Every region (in declared order) that overlaps `bounds` in `dimension`. */
export function regionsOverlappingBounds(
  regions: readonly ProtectedRegion[],
  bounds: Bounds,
  dimension: Dimension,
): ProtectedRegion[] {
  return regions.filter(
    (r) => r.dimension === dimension && regionOverlapsBounds(r, bounds),
  );
}

/** First region (in declared order) that contains `pos` in `dimension`. */
export function findRegionAt(
  regions: readonly ProtectedRegion[],
  pos: Position,
  dimension: Dimension,
): ProtectedRegion | undefined {
  return regions.find(
    (r) => r.dimension === dimension && regionContains(r, pos),
  );
}

/**
 * Load and validate the region config. Returns an empty config (no regions)
 * if the file does not exist, so a fresh install still enforces block-type
 * protection. Throws a ZodError if the file exists but is malformed — we would
 * rather fail loudly than silently run with no protections.
 */
export function loadRegionConfig(file: string = regionConfigPath()): RegionConfig {
  if (!existsSync(file)) return { regions: [] };
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  return RegionConfigSchema.parse(raw);
}

/** Persist a region config (pretty-printed) to disk. */
export function saveRegionConfig(
  config: RegionConfig,
  file: string = regionConfigPath(),
): void {
  const normalized: RegionConfig = {
    ...config,
    regions: config.regions.map(normalizeRegion),
  };
  writeFileSync(file, JSON.stringify(normalized, null, 2) + "\n", "utf8");
}

/** Add (or replace by name) a region, returning the updated config. */
export function addRegion(
  config: RegionConfig,
  region: ProtectedRegion,
): RegionConfig {
  const normalized = normalizeRegion(region);
  const regions = config.regions.filter((r) => r.name !== normalized.name);
  regions.push(normalized);
  return { ...config, regions };
}

/** Remove a region by name. Reports whether anything was removed. */
export function removeRegion(
  config: RegionConfig,
  name: string,
): { config: RegionConfig; removed: boolean } {
  const regions = config.regions.filter((r) => r.name !== name);
  return { config: { ...config, regions }, removed: regions.length !== config.regions.length };
}

/**
 * Import regions from another JSON file. With `mode: "merge"` (default),
 * imported regions are added/replaced by name; with `mode: "replace"`, the
 * imported regions become the full set. Protected block types are merged.
 */
export function importRegionConfig(
  current: RegionConfig,
  file: string,
  mode: "merge" | "replace" = "merge",
): { config: RegionConfig; imported: number } {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const incoming = RegionConfigSchema.parse(raw);

  let config: RegionConfig;
  if (mode === "replace") {
    config = { ...incoming, regions: incoming.regions.map(normalizeRegion) };
  } else {
    config = current;
    for (const region of incoming.regions) config = addRegion(config, region);
    if (incoming.protectedBlockTypes) {
      const merged = new Set([
        ...(current.protectedBlockTypes ?? []),
        ...incoming.protectedBlockTypes,
      ]);
      config = { ...config, protectedBlockTypes: [...merged] };
    }
  }
  return { config, imported: incoming.regions.length };
}
