/**
 * World Oracle — seed/world intelligence as HINTS, never ground truth.
 *
 * A {@link WorldOracle} answers "where, roughly, is the nearest X?" — the
 * nearest jungle, the nearest village, where diamonds tend to be. It is an
 * *exploration aid*, not an authority:
 *
 *  - Biome / structure answers guide WHERE to explore; they are approximate and
 *    may be stale or wrong (mods, custom worldgen, an unknown seed).
 *  - Resource answers are HEURISTICS (ore Y-bands, surface strategies), not
 *    block-exact coordinates — the agent must branch-mine / search and VERIFY
 *    in-world before acting.
 *  - Every result carries a `confidence` and a `source`, and callers are
 *    expected to treat a hint as a prior to confirm, not a fact to trust.
 *
 * The shipped implementation is a deterministic {@link import("./mockOracle.js").MockWorldOracle}.
 * The interface is intentionally shaped so a local seed tool (e.g. cubiomes via
 * a child process or WASM) can be dropped in later behind the same methods,
 * returning `confidence: "exact"` for biome/structure queries it can compute.
 */

import type { Dimension, Position } from "../types/index.js";

/** How much to trust a hint. Exploration must still confirm in-world. */
export type HintConfidence = "exact" | "approximate" | "heuristic";

/** Common shape for a located hint. */
interface LocatedHint {
  /** Approximate location to head toward. A HINT — verify on arrival. */
  position: Position;
  dimension: Dimension;
  /** Straight-line distance from the query origin, in blocks (approximate). */
  distance: number;
  confidence: HintConfidence;
  /** Provider that produced this hint ("mock", "cubiomes", …). */
  source: string;
  /** Optional human-readable guidance for the agent/operator. */
  note?: string;
}

/** The nearest matching biome (approximate center). */
export interface BiomeHint extends LocatedHint {
  biome: string;
}

/** The nearest matching structure (village, stronghold, fortress, …). */
export interface StructureHint extends LocatedHint {
  structure: string;
}

/**
 * Where/how to look for a resource. Deliberately NOT a single coordinate:
 * resources are found by exploring a band/area, so this returns candidate
 * positions plus a strategy the agent should follow and then verify.
 */
export interface ResourceHint {
  resource: string;
  dimension: Dimension;
  /** Candidate places to start searching (heuristic, unordered). */
  candidates: Position[];
  /** Inclusive Y-band where the resource is plausible, when applicable. */
  yRange?: { min: number; max: number; best: number };
  /** Plain-language search strategy (e.g. "branch-mine at y=-59"). */
  strategy: string;
  /** Always heuristic — ore/resource locations require exploration. */
  confidence: "heuristic";
  source: string;
}

/** What the oracle knows about the world/seed itself. */
export interface SeedInfo {
  /** The seed, if known. A mock/unknown-seed provider leaves this undefined. */
  seed?: string;
  /** True when the provider can actually compute from a real seed. */
  seedKnown: boolean;
  /** Dimensions the provider can answer for. */
  dimensions: Dimension[];
  source: string;
  /** Caveats the operator should know (e.g. "mock — answers are synthetic"). */
  notes: string;
}

/**
 * Seed/world intelligence provider. All methods are async so a real provider
 * can shell out to a seed tool. A `null` return means "no answer" (e.g. unknown
 * biome name, or the provider cannot compute it) — never a fabricated location.
 */
export interface WorldOracle {
  /** Nearest matching biome to `origin`, or null if not answerable. */
  getNearestBiome(
    biomeName: string,
    origin: Position,
    dimension?: Dimension,
  ): Promise<BiomeHint | null>;

  /** Nearest matching structure to `origin`, or null if not answerable. */
  getNearestStructure(
    structureName: string,
    origin: Position,
    dimension?: Dimension,
  ): Promise<StructureHint | null>;

  /** Heuristic guidance for finding a resource near `origin`, or null. */
  getResourceHint(
    resourceName: string,
    origin: Position,
    dimension?: Dimension,
  ): Promise<ResourceHint | null>;

  /** The biome at a specific position (best-effort). */
  getBiomeAt(position: Position, dimension?: Dimension): Promise<string>;

  /** What the provider knows about the world/seed. */
  getSeedInfo(): Promise<SeedInfo>;
}
