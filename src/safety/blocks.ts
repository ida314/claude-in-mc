/**
 * Block-name reasoning for the protection layer.
 *
 * Minecraft block ids are namespaced and varied ("minecraft:oak_log",
 * "spruce_door", "wall_torch", "white_bed"), while protection rules are written
 * against generic families ("door", "torch", "bed"). This module normalizes
 * names and matches them against type families using whole-token matching so a
 * rule for "bed" protects "white_bed" without ever matching "bedrock".
 *
 * It also encodes the heuristics for spotting player builds near candidate
 * wood, so the harvester never chops a tree that is part of someone's base.
 */

/**
 * Block families that are almost always part of a player build. Used both as
 * the default `protectedBlockTypes` and as base markers for adjacency checks.
 * Generic family names; matched against real ids via {@link blockMatchesType}.
 */
export const DEFAULT_PROTECTED_BLOCK_TYPES: readonly string[] = [
  "chest",
  "trapped_chest",
  "barrel",
  "furnace",
  "blast_furnace",
  "smoker",
  "crafting_table",
  "enchanting_table",
  "anvil",
  "beacon",
  "hopper",
  "dropper",
  "dispenser",
  "redstone_wire",
  "repeater",
  "comparator",
  "observer",
  "piston",
  "sticky_piston",
  "lever",
  "button",
  "pressure_plate",
  "bed",
  "door",
  "trapdoor",
  "lantern",
  "torch",
  "nether_portal",
  "end_portal_frame",
];

/**
 * Blocks whose presence next to a piece of wood strongly implies the wood is
 * part of a player build (a log cabin wall, a fenced tree farm, a torched
 * path). Breaking such wood would damage the build, so the harvester refuses.
 */
export const BASE_MARKER_BLOCK_TYPES: readonly string[] = [
  "chest",
  "trapped_chest",
  "barrel",
  "furnace",
  "blast_furnace",
  "smoker",
  "crafting_table",
  "door",
  "trapdoor",
  "torch",
  "lantern",
  "glass",
  "glass_pane",
  "bed",
  "fence",
  "fence_gate",
  "stairs",
  "slab",
  "wall",
  "redstone_wire",
  "repeater",
  "comparator",
  "hopper",
  "rail",
  "ladder",
  "campfire",
  "sign",
  "banner",
  "bookshelf",
];

/** Token families that identify harvestable "wood" the agent might gather. */
const WOOD_TOKENS: readonly string[] = [
  "log",
  "wood",
  "planks",
  "stem",
  "hyphae",
  "stripped",
];

/** Tokens that identify leaf blocks (used for natural-tree detection). */
const LEAF_TOKENS: readonly string[] = ["leaves"];

/** Tokens that identify the trunk of a tree. */
const LOG_TOKENS: readonly string[] = ["log", "stem", "wood", "hyphae"];

/** Strip the optional "minecraft:" namespace and lowercase. */
export function normalizeBlockName(name: string): string {
  return name.trim().toLowerCase().replace(/^minecraft:/, "");
}

/** Split a normalized block name into its underscore-separated tokens. */
export function tokenize(name: string): string[] {
  return normalizeBlockName(name).split("_").filter(Boolean);
}

/** True if `needle` appears as a contiguous run of tokens within `haystack`. */
function containsTokenRun(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

/**
 * Match a concrete block id against a generic type family using whole-token
 * matching. Examples: ("oak_door", "door") → true; ("white_bed", "bed") → true;
 * ("bedrock", "bed") → false; ("wall_torch", "torch") → true.
 */
export function blockMatchesType(blockName: string, type: string): boolean {
  return containsTokenRun(tokenize(blockName), tokenize(type));
}

/** True if `blockName` matches any family in `protectedTypes`. */
export function isProtectedBlockType(
  blockName: string,
  protectedTypes: readonly string[] = DEFAULT_PROTECTED_BLOCK_TYPES,
): boolean {
  return protectedTypes.some((t) => blockMatchesType(blockName, t));
}

/** True if `blockName` looks like a base marker (chest/door/torch/...). */
export function isBaseMarker(blockName: string): boolean {
  return BASE_MARKER_BLOCK_TYPES.some((t) => blockMatchesType(blockName, t));
}

/** True if the block is harvestable wood (log/wood/planks/stripped/stem). */
export function isWoodLike(blockName: string): boolean {
  const tokens = tokenize(blockName);
  return WOOD_TOKENS.some((t) => tokens.includes(t));
}

/** True if the block is a leaf block. */
export function isLeaf(blockName: string): boolean {
  const tokens = tokenize(blockName);
  return LEAF_TOKENS.some((t) => tokens.includes(t));
}

/** True if the block is a tree trunk (log/stem/wood/hyphae). */
export function isLog(blockName: string): boolean {
  const tokens = tokenize(blockName);
  return LOG_TOKENS.some((t) => tokens.includes(t));
}
