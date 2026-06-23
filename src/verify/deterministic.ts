/**
 * Deterministic verifiers.
 *
 * These are machine-checkable predicates over structured evidence — no LLM, no
 * guesswork. Each is a factory returning a {@link Verifier} so they share one
 * interface and compose (see {@link combineVerifiers}). They are the bedrock the
 * fuzzy verifier and the promotion system build on: a fuzzy verdict is only
 * trusted alongside deterministic checks, and a skill is never promoted if
 * {@link verifyNoProtectionViolations} fails.
 */

import type { Bounds, Position } from "../types/index.js";
import type { WorldView } from "../safety/protectionService.js";
import { blockMatchesType, normalizeBlockName } from "../safety/blocks.js";
import { scanBlueprint, type BlueprintSpec } from "../build/blueprint.js";
import {
  boundsContains,
  makeResult,
  type Verifier,
  type VerificationInput,
  type VerifierResult,
} from "./types.js";

/** Block families that emit light (a "light source" for a house). */
const LIGHT_SOURCE_TYPES: readonly string[] = [
  "torch",
  "lantern",
  "glowstone",
  "sea_lantern",
  "shroomlight",
  "campfire",
  "jack_o_lantern",
  "redstone_lamp",
  "candle",
  "end_rod",
  "froglight",
];

/** Block families that count as a "utility" block in a house. */
const UTILITY_TYPES: readonly string[] = [
  "chest",
  "barrel",
  "bed",
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
];

/** Block families that act as an entrance. */
const DOOR_TYPES: readonly string[] = ["door"];

function matchesAny(name: string, families: readonly string[]): boolean {
  return families.some((f) => blockMatchesType(name, f));
}

/** Sum inventory counts for every item whose id is in `itemName`'s family. */
function inventoryCount(
  input: VerificationInput,
  itemName: string,
): number {
  const items = input.inventory?.items ?? {};
  let total = 0;
  for (const [id, n] of Object.entries(items)) {
    if (id === itemName || blockMatchesType(id, itemName)) total += n;
  }
  return total;
}

/**
 * Verify the inventory holds at least `count` of `itemName` (matched by block
 * family, so "log" counts all logs). Concrete, deterministic.
 */
export function verifyInventoryCount(itemName: string, count: number): Verifier {
  return {
    kind: "deterministic",
    description: `inventory contains >= ${count} ${itemName}`,
    verify(input) {
      const have = inventoryCount(input, itemName);
      const success = have >= count;
      return Promise.resolve(
        makeResult({
          success,
          reasons: [`have ${have} ${itemName}, need ${count}`],
          missingRequirements: success ? [] : [`${count - have} more ${itemName}`],
          recommendedNextActions: success
            ? []
            : [`gather or craft ${count - have} more ${itemName}`],
        }),
      );
    },
  };
}

/**
 * Verify a block matching `blockName` exists at `position`. Concrete check that
 * a place/build step took effect.
 */
export function verifyBlockPlaced(position: Position, blockName: string): Verifier {
  return {
    kind: "deterministic",
    description: `${blockName} placed at ${position.x},${position.y},${position.z}`,
    verify(input) {
      const block = input.world?.blockAt(position);
      const name = block?.name ? normalizeBlockName(block.name) : null;
      const success = !!name && blockMatchesType(name, blockName);
      return Promise.resolve(
        makeResult({
          success,
          reasons: [
            success
              ? `found ${name} at target`
              : `expected ${blockName} at target, found ${name ?? "air/unknown"}`,
          ],
          missingRequirements: success ? [] : [`${blockName} at ${position.x},${position.y},${position.z}`],
          recommendedNextActions: success ? [] : [`place ${blockName} at the target position`],
        }),
      );
    },
  };
}

/**
 * Verify the bot's final position lies within `region` (and `dimension`, if the
 * verifier was given one and the input supplies one).
 */
export function verifyReachedRegion(
  region: Bounds,
  dimension?: VerificationInput["dimension"],
): Verifier {
  return {
    kind: "deterministic",
    description: `bot reached region ${JSON.stringify(region.min)}..${JSON.stringify(region.max)}`,
    verify(input) {
      const pos = input.position;
      if (!pos) {
        return Promise.resolve(
          makeResult({
            success: false,
            reasons: ["no position evidence — failing closed"],
            missingRequirements: ["bot position"],
          }),
        );
      }
      const dimOk = !dimension || !input.dimension || input.dimension === dimension;
      const inside = boundsContains(region, pos);
      const success = inside && dimOk;
      return Promise.resolve(
        makeResult({
          success,
          reasons: [
            inside ? "position is inside the target region" : "position is outside the target region",
            ...(dimOk ? [] : [`wrong dimension: in ${input.dimension}, want ${dimension}`]),
          ],
          missingRequirements: success ? [] : ["arrive inside the target region"],
          recommendedNextActions: success ? [] : ["navigate to the region center"],
        }),
      );
    },
  };
}

/**
 * Verify that NO protected-region or protected-block violation occurred during
 * the attempt. A "violation" is any protection event that was denied (the skill
 * tried to break/place a protected thing) or allowed only by the disposable
 * two-key override. This is the gate the promotion system requires: a skill
 * that only "succeeded" by griefing protected builds must never be promoted.
 */
export function verifyNoProtectionViolations(): Verifier {
  return {
    kind: "deterministic",
    description: "no protected-region or protected-block violations occurred",
    verify(input) {
      const events = input.protectionEvents ?? [];
      const violations = events.filter(
        (e) => e.decision === "denied" || e.decision === "allowed_by_override",
      );
      const success = violations.length === 0;
      const reasons = success
        ? ["no protection violations recorded"]
        : violations.map(
            (v) =>
              `${v.decision} ${v.action} at ${v.position.x},${v.position.y},${v.position.z}` +
              `${v.matchedRegion ? ` (region ${v.matchedRegion})` : ""}` +
              `${v.matchedRule ? ` (rule ${v.matchedRule})` : ""}`,
          );
      return Promise.resolve(
        makeResult({
          success,
          reasons,
          missingRequirements: success ? [] : ["complete the task without touching protected blocks/regions"],
          recommendedNextActions: success
            ? []
            : ["choose targets outside protected regions and avoid infrastructure blocks"],
        }),
      );
    },
  };
}

/** A geometric summary of the cuboid, computed by walking `world.blockAt`. */
interface HouseScan {
  solidCells: number;
  interiorCells: number;
  interiorAir: number;
  roofCoverage: number; // 0..1 of the top-layer footprint that is solid
  wallCoverage: number; // 0..1 of the perimeter columns that are solid
  hasDoor: boolean;
  hasLight: boolean;
  hasUtility: boolean;
  distinctMaterials: number;
  dominantMaterialShare: number; // 0..1 share of the most common solid block
}

function scanHouse(world: WorldView, bounds: Bounds): HouseScan {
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

  const solid = (p: Position): string | null => {
    const b = world.blockAt(p);
    return b?.name ? normalizeBlockName(b.name) : null;
  };

  let solidCells = 0;
  let interiorCells = 0;
  let interiorAir = 0;
  let hasDoor = false;
  let hasLight = false;
  let hasUtility = false;
  const materials = new Map<string, number>();

  for (let x = lo.x; x <= hi.x; x++) {
    for (let y = lo.y; y <= hi.y; y++) {
      for (let z = lo.z; z <= hi.z; z++) {
        const name = solid({ x, y, z });
        const isInterior =
          x > lo.x && x < hi.x && y > lo.y && y < hi.y && z > lo.z && z < hi.z;
        if (isInterior) interiorCells++;
        if (!name) {
          if (isInterior) interiorAir++;
          continue;
        }
        solidCells++;
        materials.set(name, (materials.get(name) ?? 0) + 1);
        if (!hasDoor && matchesAny(name, DOOR_TYPES)) hasDoor = true;
        if (!hasLight && matchesAny(name, LIGHT_SOURCE_TYPES)) hasLight = true;
        if (!hasUtility && matchesAny(name, UTILITY_TYPES)) hasUtility = true;
      }
    }
  }

  // Roof coverage: fraction of the top-layer footprint (y = hi.y) that is solid.
  let roofSolid = 0;
  let roofTotal = 0;
  for (let x = lo.x; x <= hi.x; x++) {
    for (let z = lo.z; z <= hi.z; z++) {
      roofTotal++;
      if (solid({ x, y: hi.y, z })) roofSolid++;
    }
  }

  // Wall coverage: fraction of perimeter (x,z) columns that have any solid block
  // in the vertical span between floor and roof.
  let wallSolid = 0;
  let wallTotal = 0;
  for (let x = lo.x; x <= hi.x; x++) {
    for (let z = lo.z; z <= hi.z; z++) {
      const isPerimeter = x === lo.x || x === hi.x || z === lo.z || z === hi.z;
      if (!isPerimeter) continue;
      wallTotal++;
      let columnSolid = false;
      for (let y = lo.y + 1; y <= hi.y; y++) {
        if (solid({ x, y, z })) {
          columnSolid = true;
          break;
        }
      }
      if (columnSolid) wallSolid++;
    }
  }

  const distinctMaterials = materials.size;
  const dominant = Math.max(0, ...materials.values());
  const dominantMaterialShare = solidCells > 0 ? dominant / solidCells : 0;

  return {
    solidCells,
    interiorCells,
    interiorAir,
    roofCoverage: roofTotal > 0 ? roofSolid / roofTotal : 0,
    wallCoverage: wallTotal > 0 ? wallSolid / wallTotal : 0,
    hasDoor,
    hasLight,
    hasUtility,
    distinctMaterials,
    dominantMaterialShare,
  };
}

/** Tunable coverage thresholds for the deterministic house check. */
export interface BasicHouseOptions {
  /** Min fraction of the top layer that must be solid to count as a roof. */
  roofCoverage?: number;
  /** Min fraction of perimeter columns that must be solid to count as walls. */
  wallCoverage?: number;
}

/**
 * Verify a cuboid contains a *basic* house: enclosed walls, a roof, a door, a
 * walkable interior, a light source, and at least one utility block. Uses
 * structured area scans (walks the bounds via `world.blockAt`) — no LLM. Soft
 * qualities ("not just a dirt box", coherent shape, safe from mobs, accessible
 * entrance) influence the score but do not flip a hard success.
 */
export function verifyBasicHouse(bounds: Bounds, opts: BasicHouseOptions = {}): Verifier {
  const roofMin = opts.roofCoverage ?? 0.5;
  const wallMin = opts.wallCoverage ?? 0.5;
  return {
    kind: "deterministic",
    description: "cuboid contains a basic enclosed house",
    verify(input): Promise<VerifierResult> {
      if (!input.world) {
        return Promise.resolve(
          makeResult({
            success: false,
            reasons: ["no world evidence — failing closed"],
            missingRequirements: ["world scan"],
          }),
        );
      }
      const s = scanHouse(input.world, bounds);

      const hard: Array<{ ok: boolean; name: string }> = [
        { ok: s.wallCoverage >= wallMin, name: "enclosed walls" },
        { ok: s.roofCoverage >= roofMin, name: "roof" },
        { ok: s.hasDoor, name: "door" },
        { ok: s.interiorAir > 0, name: "walkable interior" },
        { ok: s.hasLight, name: "light source" },
        { ok: s.hasUtility, name: "utility block (chest/bed/crafting table)" },
      ];

      const soft: Array<{ ok: boolean; name: string }> = [
        { ok: s.distinctMaterials > 1 || s.dominantMaterialShare < 0.85, name: "not just a dirt box" },
        { ok: s.solidCells >= 8 && s.interiorCells > 0, name: "roughly coherent shape" },
        { ok: s.hasLight && s.wallCoverage >= wallMin && s.roofCoverage >= roofMin, name: "safe from mobs" },
        { ok: s.hasDoor && s.wallCoverage >= wallMin, name: "accessible entrance" },
      ];

      const missingRequirements = hard.filter((h) => !h.ok).map((h) => h.name);
      const success = missingRequirements.length === 0;
      const satisfied = hard.filter((h) => h.ok).length + soft.filter((h) => h.ok).length;
      const score = satisfied / (hard.length + soft.length);

      const reasons = [
        `walls ${(s.wallCoverage * 100) | 0}%, roof ${(s.roofCoverage * 100) | 0}%`,
        `interior air ${s.interiorAir}, solid blocks ${s.solidCells}, materials ${s.distinctMaterials}`,
        `door=${s.hasDoor} light=${s.hasLight} utility=${s.hasUtility}`,
        ...soft.filter((x) => !x.ok).map((x) => `soft gap: ${x.name}`),
      ];

      return Promise.resolve(
        makeResult({
          success,
          score,
          reasons,
          missingRequirements,
          recommendedNextActions: missingRequirements.map((m) => `add ${m}`),
        }),
      );
    },
  };
}

/**
 * Verify a structure was built to a {@link BlueprintSpec}: every non-air
 * placement is present in-world (matched by block family). Walks the spec's
 * placements via `world.blockAt` — no LLM. `minMatchRatio` (default 1.0)
 * requires a full build; lower it to accept a partial structure.
 *
 * Pair with {@link verifyNoProtectionViolations} (via {@link combineVerifiers})
 * so a build that "succeeded" by clearing/placing through protected blocks
 * still fails verification.
 */
export function verifyBlueprint(spec: BlueprintSpec, minMatchRatio = 1.0): Verifier {
  return {
    kind: "deterministic",
    description: `structure matches blueprint "${spec.metadata.name}"`,
    verify(input) {
      if (!input.world) {
        return Promise.resolve(
          makeResult({
            success: false,
            reasons: ["no world evidence — failing closed"],
            missingRequirements: ["world scan"],
          }),
        );
      }
      const scan = scanBlueprint(input.world, spec);
      const success = scan.matchRatio >= minMatchRatio;
      const missing = [
        ...scan.missing.map(
          (m) => `${m.blockName} at ${m.position.x},${m.position.y},${m.position.z}`,
        ),
        ...scan.mismatched.map(
          (m) =>
            `${m.expected} at ${m.position.x},${m.position.y},${m.position.z} (found ${m.found})`,
        ),
      ];
      return Promise.resolve(
        makeResult({
          success,
          score: scan.matchRatio,
          reasons: [
            `${scan.present}/${scan.expected} placements present ` +
              `(${(scan.matchRatio * 100) | 0}%), need >= ${(minMatchRatio * 100) | 0}%`,
            ...(scan.mismatched.length ? [`${scan.mismatched.length} mismatched block(s)`] : []),
          ],
          missingRequirements: success ? [] : missing.slice(0, 20),
          recommendedNextActions: success
            ? []
            : ["place the missing/mismatched blueprint blocks (skipping protected cells)"],
        }),
      );
    },
  };
}

/**
 * Combine verifiers with AND semantics: success requires every part to succeed,
 * the score is the mean, and reasons/missing/next are concatenated. Used to gate
 * a fuzzy verdict behind deterministic checks (e.g. no-protection-violations).
 */
export function combineVerifiers(
  description: string,
  verifiers: readonly Verifier[],
): Verifier {
  const kind = verifiers.some((v) => v.kind === "fuzzy") ? "fuzzy" : "deterministic";
  return {
    kind,
    description,
    async verify(input) {
      const results = await Promise.all(verifiers.map((v) => v.verify(input)));
      const success = results.every((r) => r.success);
      const score = results.length
        ? results.reduce((a, r) => a + r.score, 0) / results.length
        : 1;
      return makeResult({
        success,
        score,
        reasons: results.flatMap((r) => r.reasons),
        missingRequirements: results.flatMap((r) => r.missingRequirements),
        recommendedNextActions: results.flatMap((r) => r.recommendedNextActions),
        usedLlm: results.some((r) => r.usedLlm),
      });
    },
  };
}
