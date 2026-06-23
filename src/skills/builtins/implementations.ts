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
import {
  boxHouseBlueprint,
  blueprintBounds,
  estimateMaterials,
  toBlueprint,
} from "../../build/blueprint.js";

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
 * doorway with a door, a light, and a utility block) from a declarative
 * {@link BlueprintSpec}, applied via the one protection-gated buildBlueprint API.
 */
export async function buildSimpleBoxHouseSkill(ctx: SkillContext, params: Params) {
  const origin = (params.origin as Position) ?? { x: 0, y: 64, z: 0 };
  const spec = boxHouseBlueprint({
    origin,
    width: Math.max(3, Number(params.width ?? 5)),
    depth: Math.max(3, Number(params.depth ?? 5)),
    height: Math.max(3, Number(params.height ?? 3)),
    ...(params.wallBlock !== undefined ? { wallBlock: String(params.wallBlock) } : {}),
    ...(params.floorBlock !== undefined ? { floorBlock: String(params.floorBlock) } : {}),
    ...(params.roofBlock !== undefined ? { roofBlock: String(params.roofBlock) } : {}),
    ...(params.doorBlock !== undefined ? { doorBlock: String(params.doorBlock) } : {}),
    ...(params.lightBlock !== undefined ? { lightBlock: String(params.lightBlock) } : {}),
    ...(params.utilityBlock !== undefined ? { utilityBlock: String(params.utilityBlock) } : {}),
  });

  const materials = estimateMaterials(spec);
  const result = await ctx.buildBlueprint(toBlueprint(spec));
  return {
    placed: result.placed.length,
    skippedProtected: result.skippedProtected.length,
    materials,
    bounds: blueprintBounds(spec),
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
