/**
 * Deterministic mock planner.
 *
 * Decomposes goals with simple, inspectable heuristics and emits a fully valid
 * {@link Plan} (it round-trips through {@link PlanSchema} so its output obeys the
 * same contract the LLM planner must). It is the default planner for offline
 * dry-runs and the fixture for tests — no model, no network, no flakiness.
 *
 * The subgoals it produces reference the built-in skills by id (gather_block,
 * build_simple_box_house, verify_inventory_count, verify_basic_house, ...), so
 * the run loop can select and execute them against a mock world.
 */

import { PlanSchema } from "./schema.js";
import type { Plan, PlanRequest, PlanSubgoal, Planner, SubgoalType } from "./types.js";

interface Coord {
  x: number;
  y: number;
  z: number;
}

/**
 * Block ids whose canonical form is already plural (do not de-pluralize these).
 * Minecraft ids are inconsistent: `oak_log` is singular but `oak_planks`,
 * `oak_leaves`, `iron_bars`, ... are plural.
 */
const PLURAL_BLOCK_TAILS = new Set([
  "planks",
  "leaves",
  "bars",
  "rails",
  "bricks",
  "stairs",
  "bones",
  "scutes",
  "scaffolding",
]);

/**
 * Canonicalize a parsed item id toward a real block id: the goal parser turns
 * "oak logs" into "oak_logs", but the block is "oak_log". De-pluralize the last
 * token unless it is a known already-plural block tail. Best-effort and only
 * affects the mock planner's emitted criteria.
 */
export function canonicalItem(item: string): string {
  const parts = item.toLowerCase().split("_");
  const last = parts[parts.length - 1];
  if (!last || last.length <= 3 || PLURAL_BLOCK_TAILS.has(last)) return parts.join("_");
  if (last.endsWith("es") && (last.endsWith("ches") || last.endsWith("shes"))) {
    parts[parts.length - 1] = last.slice(0, -2); // torches -> torch
  } else if (last.endsWith("s") && !last.endsWith("ss")) {
    parts[parts.length - 1] = last.slice(0, -1); // logs -> log, stones -> stone
  }
  return parts.join("_");
}

/** Best-effort "x,y,z" / "x y z" coordinate extraction from goal text. */
function extractCoord(text: string): Coord | null {
  const m = text.match(/(-?\d+)\s*[, ]\s*(-?\d+)\s*[, ]\s*(-?\d+)/);
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
}

function subgoal(
  index: number,
  type: SubgoalType,
  description: string,
  successCriteria: Record<string, unknown>,
  preferredSkill: string | null,
): PlanSubgoal {
  return { id: `s${index}`, description, type, successCriteria, preferredSkill };
}

/** Decompose a goal deterministically. Pure. */
export function planFor(request: PlanRequest): Plan {
  const text = request.goalText.trim();
  const lower = text.toLowerCase();
  const subgoals: PlanSubgoal[] = [];
  let strategy: Plan["verificationStrategy"] = { type: "deterministic", criteria: {} };

  if (request.goalKind === "concrete" && request.target?.item) {
    const item = canonicalItem(request.target.item);
    const count = request.target.quantity ?? 1;
    const crit = { item, count };

    if (/^(craft|make)\b/.test(lower)) {
      subgoals.push(subgoal(1, "craft", `Craft ${count} ${item}`, crit, "craft_item"));
    } else if (/^smelt\b/.test(lower)) {
      subgoals.push(subgoal(1, "smelt", `Smelt ${count} ${item}`, crit, "craft_item"));
    } else {
      subgoals.push(subgoal(1, "gather", `Gather ${count} ${item}`, crit, "gather_block"));
    }
    subgoals.push(
      subgoal(2, "verify", `Verify the inventory holds ${count} ${item}`, crit, "verify_inventory_count"),
    );
    strategy = { type: "deterministic", criteria: crit };
  } else if (/\b(house|home|shelter|cabin|base|hut)\b/.test(lower)) {
    // A starter-house build: gather materials, build, then verify the structure.
    const origin: Coord = extractCoord(text) ?? { x: 0, y: 64, z: 0 };
    const width = 5;
    const depth = 5;
    const height = 3;
    const bounds = {
      min: { ...origin },
      max: { x: origin.x + width - 1, y: origin.y + height - 1, z: origin.z + depth - 1 },
    };
    subgoals.push(
      subgoal(1, "gather", "Gather building wood (oak logs)", { item: "oak_log", count: 16 }, "gather_block"),
    );
    subgoals.push(
      subgoal(
        2,
        "build",
        "Build a small enclosed starter house",
        { origin, width, depth, height, bounds },
        "build_simple_box_house",
      ),
    );
    subgoals.push(
      subgoal(3, "verify", "Verify the structure is a basic house", { bounds }, "verify_basic_house"),
    );
    strategy = { type: "hybrid", criteria: { bounds } };
  } else if (/\b(go to|travel|navigate|reach|walk to|head to)\b/.test(lower)) {
    const target = extractCoord(text) ?? { x: 0, y: 64, z: 0 };
    subgoals.push(
      subgoal(1, "navigate", `Navigate to ${target.x},${target.y},${target.z}`, { location: target }, "navigate_to"),
    );
    strategy = { type: "deterministic", criteria: { location: target } };
  } else {
    // Generic fuzzy goal: explore, then leave verification to an LLM rubric.
    subgoals.push(
      subgoal(1, "explore", `Interpret and pursue: "${text}"`, { goal: text }, null),
    );
    strategy = { type: "fuzzy", criteria: { goal: text } };
  }

  const plan: Plan = {
    goal: text,
    assumptions:
      request.goalKind === "concrete"
        ? ["The required resources exist within search range."]
        : ["The goal is interpreted as a small, self-contained build/task near the bot."],
    subgoals,
    verificationStrategy: strategy,
  };

  // Round-trip through the schema so the mock obeys the same contract as the LLM.
  return PlanSchema.parse(plan) as Plan;
}

/** A deterministic {@link Planner} for offline runs and tests. */
export function makeMockPlanner(): Planner {
  return {
    name: "mock",
    plan(request: PlanRequest): Promise<Plan> {
      return Promise.resolve(planFor(request));
    },
  };
}
