/**
 * A deterministic mock {@link WorldOracle}.
 *
 * It fabricates *plausible, stable* answers without a real seed: biome and
 * structure hints are placed at a deterministic offset from the query origin
 * (so tests are repeatable), and resource hints encode real ore Y-bands and
 * search strategies. Everything it returns is explicitly low-confidence
 * (`approximate`/`heuristic`) and tagged `source: "mock"` — the agent is meant
 * to treat these as exploration priors and verify in-world.
 *
 * Swapping in a real provider (cubiomes, etc.) later means implementing the same
 * {@link WorldOracle} interface and returning `confidence: "exact"` for queries
 * it can actually compute from the seed.
 */

import type { Dimension, Position } from "../types/index.js";
import type {
  BiomeHint,
  ResourceHint,
  SeedInfo,
  StructureHint,
  WorldOracle,
} from "./oracle.js";

/** Real-ish ore Y-bands (1.18+ distribution), used for resource heuristics. */
const ORE_Y_BANDS: Record<string, { min: number; max: number; best: number }> = {
  diamond: { min: -64, max: 16, best: -59 },
  redstone: { min: -64, max: 15, best: -59 },
  lapis_lazuli: { min: -64, max: 64, best: 0 },
  gold: { min: -64, max: 32, best: -16 },
  iron: { min: -24, max: 256, best: 16 },
  copper: { min: -16, max: 112, best: 48 },
  coal: { min: 0, max: 256, best: 96 },
  emerald: { min: -16, max: 256, best: 232 },
};

/** Aliases so "diamonds"/"diamond_ore" map to the "diamond" band. */
const RESOURCE_ALIASES: Record<string, string> = {
  diamonds: "diamond",
  diamond_ore: "diamond",
  deepslate_diamond_ore: "diamond",
  iron_ore: "iron",
  raw_iron: "iron",
  gold_ore: "gold",
  raw_gold: "gold",
  coal_ore: "coal",
  redstone_ore: "redstone",
  lapis: "lapis_lazuli",
  lapis_ore: "lapis_lazuli",
  copper_ore: "copper",
  emerald_ore: "emerald",
};

/** Biomes the mock "knows about" (used by getBiomeAt's deterministic pick). */
const OVERWORLD_BIOMES: readonly string[] = [
  "plains",
  "forest",
  "birch_forest",
  "taiga",
  "savanna",
  "desert",
  "jungle",
  "swamp",
  "snowy_plains",
  "ocean",
  "beach",
  "windswept_hills",
];

const NETHER_BIOMES: readonly string[] = [
  "nether_wastes",
  "soul_sand_valley",
  "crimson_forest",
  "warped_forest",
  "basalt_deltas",
];

const END_BIOMES: readonly string[] = ["the_end", "end_highlands", "end_barrens"];

export interface MockWorldOracleOptions {
  /** Optional fake seed string surfaced via getSeedInfo (still seedKnown=false). */
  seed?: string;
  /** Override the search radius used to place fabricated hints. Default 2000. */
  hintRadius?: number;
}

/** Small deterministic string hash (FNV-1a) → unsigned 32-bit int. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function normalize(name: string): string {
  return name.trim().toLowerCase().replace(/^minecraft:/, "");
}

function biomesFor(dimension: Dimension): readonly string[] {
  if (dimension === "nether") return NETHER_BIOMES;
  if (dimension === "end") return END_BIOMES;
  return OVERWORLD_BIOMES;
}

export class MockWorldOracle implements WorldOracle {
  private readonly seed: string | undefined;
  private readonly hintRadius: number;

  constructor(opts: MockWorldOracleOptions = {}) {
    this.seed = opts.seed;
    this.hintRadius = opts.hintRadius ?? 2000;
  }

  /** Deterministic horizontal offset from origin, derived from a key. */
  private offsetFrom(origin: Position, key: string): { pos: Position; distance: number } {
    const h = hash32(`${this.seed ?? "mock"}:${key}`);
    const angle = (h % 360) * (Math.PI / 180);
    // Distance in [hintRadius/4, hintRadius], stable per key.
    const distance = this.hintRadius / 4 + ((h >>> 9) % (this.hintRadius - this.hintRadius / 4));
    const pos: Position = {
      x: Math.round(origin.x + Math.cos(angle) * distance),
      y: origin.y,
      z: Math.round(origin.z + Math.sin(angle) * distance),
    };
    return { pos, distance: Math.round(distance) };
  }

  getNearestBiome(
    biomeName: string,
    origin: Position,
    dimension: Dimension = "overworld",
  ): Promise<BiomeHint | null> {
    const biome = normalize(biomeName);
    if (!biomesFor(dimension).includes(biome)) {
      // Unknown biome for this dimension — return null rather than invent one.
      return Promise.resolve(null);
    }
    const { pos, distance } = this.offsetFrom(origin, `biome:${dimension}:${biome}`);
    return Promise.resolve({
      biome,
      position: pos,
      dimension,
      distance,
      confidence: "approximate",
      source: "mock",
      note: "Synthetic hint — head this direction and confirm the biome on arrival.",
    });
  }

  getNearestStructure(
    structureName: string,
    origin: Position,
    dimension: Dimension = "overworld",
  ): Promise<StructureHint | null> {
    const structure = normalize(structureName);
    if (!structure) return Promise.resolve(null);
    const { pos, distance } = this.offsetFrom(origin, `structure:${dimension}:${structure}`);
    return Promise.resolve({
      structure,
      position: pos,
      dimension,
      distance,
      confidence: "approximate",
      source: "mock",
      note: "Synthetic hint — explore toward it; structures may be offset or absent without a real seed.",
    });
  }

  getResourceHint(
    resourceName: string,
    origin: Position,
    dimension: Dimension = "overworld",
  ): Promise<ResourceHint | null> {
    const raw = normalize(resourceName);
    const resource = RESOURCE_ALIASES[raw] ?? raw;
    const band = ORE_Y_BANDS[resource];

    if (band && dimension === "overworld") {
      // Candidate branch-mine starts around origin at the best Y.
      const candidates: Position[] = [
        { x: origin.x, y: band.best, z: origin.z },
        { x: origin.x + 16, y: band.best, z: origin.z },
        { x: origin.x, y: band.best, z: origin.z + 16 },
      ];
      return Promise.resolve({
        resource,
        dimension,
        candidates,
        yRange: band,
        strategy:
          `Branch-mine around y=${band.best} (${resource} is most common between ` +
          `y=${band.min} and y=${band.max}). These are HEURISTICS — dig exploratory ` +
          `tunnels and verify ore visually; do not assume ore is at any exact cell.`,
        confidence: "heuristic",
        source: "mock",
      });
    }

    // Non-ore or wrong-dimension: a surface/exploration strategy, no Y-band.
    return Promise.resolve({
      resource,
      dimension,
      candidates: [{ ...origin }],
      strategy:
        `No mined-ore band for "${resource}" in ${dimension}. Explore the surface/` +
        `relevant biome outward from your position and gather what you find.`,
      confidence: "heuristic",
      source: "mock",
    });
  }

  getBiomeAt(position: Position, dimension: Dimension = "overworld"): Promise<string> {
    const biomes = biomesFor(dimension);
    // Deterministic per coarse 64-block cell so nearby queries agree.
    const cx = Math.floor(position.x / 64);
    const cz = Math.floor(position.z / 64);
    const idx = hash32(`${this.seed ?? "mock"}:${dimension}:${cx},${cz}`) % biomes.length;
    return Promise.resolve(biomes[idx] as string);
  }

  getSeedInfo(): Promise<SeedInfo> {
    return Promise.resolve({
      ...(this.seed ? { seed: this.seed } : {}),
      seedKnown: false,
      dimensions: ["overworld", "nether", "end"],
      source: "mock",
      notes:
        "Mock oracle: answers are synthetic and deterministic, NOT derived from a " +
        "real seed. Treat every result as an exploration hint to verify in-world. " +
        "Swap in a seed tool (e.g. cubiomes) for exact biome/structure data.",
    });
  }
}
