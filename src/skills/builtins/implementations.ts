/**
 * Executable bodies for the hand-written, approved built-in skills.
 *
 * Each function is a self-contained {@link SkillEntry}: it receives ONLY the
 * typed {@link SkillContext} and plain JSON params, and reaches the world solely
 * through the Safe Skill API. They are the worked examples future generated
 * skills are modeled on — and the canonical `implementation` source stored in
 * each artifact is literally `fn.toString()` (see `./index.ts`), so the stored
 * code and the executed code can never drift.
 */

import type { Bounds, Position } from "../../types/index.js";
import type { SkillContext } from "../context.js";

type Params = Record<string, unknown>;

/** gather_block — harvest `count` of a block, protection-filtered by the API. */
export async function gatherBlockSkill(ctx: SkillContext, params: Params) {
  const blockName = String(params.blockName ?? "oak_log");
  const count = Math.max(1, Number(params.count ?? 1));
  const result = await ctx.gatherBlock(blockName, count);
  if (result.gathered < count && result.suggestion) {
    await ctx.logObservation(result.suggestion);
  }
  return { gathered: result.gathered, skipped: result.skipped.length };
}

/** craft_item — craft `count` of an item from known recipes/ingredients. */
export async function craftItemSkill(ctx: SkillContext, params: Params) {
  const itemName = String(params.itemName ?? "");
  const count = Math.max(1, Number(params.count ?? 1));
  await ctx.craftItem(itemName, count);
  return { crafted: count, item: itemName };
}

/** navigate_to — walk to a target position. */
export async function navigateToSkill(ctx: SkillContext, params: Params) {
  const x = Number(params.x ?? 0);
  const y = Number(params.y ?? 0);
  const z = Number(params.z ?? 0);
  await ctx.navigateTo({ x, y, z });
  return { arrived: { x, y, z } };
}

/** place_block_line — lay a straight line of blocks, skipping protected cells. */
export async function placeBlockLineSkill(ctx: SkillContext, params: Params) {
  const blockName = String(params.blockName ?? "stone");
  const start = (params.start as Position) ?? { x: 0, y: 64, z: 0 };
  const axis = String(params.axis ?? "x");
  const length = Math.max(1, Number(params.length ?? 1));
  const placed: Position[] = [];
  const skipped: Position[] = [];
  for (let i = 0; i < length; i++) {
    const pos = {
      x: start.x + (axis === "x" ? i : 0),
      y: start.y + (axis === "y" ? i : 0),
      z: start.z + (axis === "z" ? i : 0),
    };
    try {
      await ctx.placeBlock(blockName, pos);
      placed.push(pos);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "PROTECTED_REGION_VIOLATION" || code === "PROTECTED_BLOCK_VIOLATION") {
        skipped.push(pos);
        await ctx.logObservation("skipped protected cell at " + pos.x + "," + pos.y + "," + pos.z);
      } else {
        throw err;
      }
    }
  }
  return { placed: placed.length, skipped: skipped.length };
}

/**
 * build_simple_box_house — build a small enclosed house (floor, walls, roof, a
 * doorway with a door, a light, and a utility block) via one protected blueprint.
 */
export async function buildSimpleBoxHouseSkill(ctx: SkillContext, params: Params) {
  const origin = (params.origin as Position) ?? { x: 0, y: 64, z: 0 };
  const width = Math.max(3, Number(params.width ?? 5));
  const depth = Math.max(3, Number(params.depth ?? 5));
  const height = Math.max(3, Number(params.height ?? 3));
  const wall = String(params.wallBlock ?? "oak_planks");
  const floor = String(params.floorBlock ?? wall);
  const roof = String(params.roofBlock ?? wall);
  const door = String(params.doorBlock ?? "oak_door");
  const light = String(params.lightBlock ?? "torch");
  const utility = String(params.utilityBlock ?? "crafting_table");

  const x0 = origin.x;
  const y0 = origin.y;
  const z0 = origin.z;
  const x1 = x0 + width - 1;
  const z1 = z0 + depth - 1;
  const y1 = y0 + height - 1;
  const doorX = x0 + ((width / 2) | 0);

  const blocks: Array<{ position: Position; blockName: string }> = [];
  // Floor and roof slabs over the footprint.
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      blocks.push({ position: { x, y: y0, z }, blockName: floor });
      blocks.push({ position: { x, y: y1, z }, blockName: roof });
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
        blocks.push({ position: { x, y, z }, blockName: wall });
      }
    }
  }
  // Door in the gap, a light and a utility block inside.
  blocks.push({ position: { x: doorX, y: y0 + 1, z: z0 }, blockName: door });
  blocks.push({ position: { x: x0 + 1, y: y0 + 1, z: z0 + 1 }, blockName: light });
  blocks.push({ position: { x: x1 - 1, y: y0 + 1, z: z1 - 1 }, blockName: utility });

  const result = await ctx.buildBlueprint({ name: "simple_box_house", blocks });
  return {
    placed: result.placed.length,
    skippedProtected: result.skippedProtected.length,
    bounds: { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } },
  };
}

/** verify_inventory_count — report whether the inventory holds enough of an item. */
export async function verifyInventoryCountSkill(ctx: SkillContext, params: Params) {
  const itemName = String(params.itemName ?? "");
  const count = Math.max(0, Number(params.count ?? 0));
  const inv = await ctx.getInventory();
  let have = 0;
  for (const id in inv.items) {
    if (id === itemName) have += inv.items[id] ?? 0;
  }
  const success = have >= count;
  await ctx.logObservation("verify inventory " + itemName + ": have " + have + "/" + count);
  return { success, have, need: count };
}

/** verify_basic_house — scan a cuboid and report presence of house essentials. */
export async function verifyBasicHouseSkill(ctx: SkillContext, params: Params) {
  const fallback: Bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 6, y: 70, z: 6 } };
  const bounds = (params.bounds as Bounds) ?? fallback;
  const scan = await ctx.scanArea(bounds);
  const ids = Object.keys(scan.blocks);
  const has = (family: string) => ids.some((id) => id.includes(family));
  const hasDoor = has("door");
  const hasLight = has("torch") || has("lantern") || has("glowstone");
  const hasUtility = has("chest") || has("crafting_table") || has("bed") || has("furnace");
  let solid = 0;
  for (const id in scan.blocks) solid += scan.blocks[id] ?? 0;
  const missing: string[] = [];
  if (!hasDoor) missing.push("door");
  if (!hasLight) missing.push("light source");
  if (!hasUtility) missing.push("utility block");
  if (solid < 8) missing.push("walls/roof");
  const success = missing.length === 0;
  await ctx.logObservation(
    "verify basic house: " + (success ? "ok" : "missing " + missing.join(",")),
  );
  return { success, missing, solid };
}
