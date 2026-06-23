/**
 * The initial library of hand-written, approved built-in skills.
 *
 * These ship as `approved` artifacts and double as the canonical examples a
 * future skill generator is shown. The stored `implementation` of each artifact
 * is literally `fn.toString()` of the matching function in `./implementations.ts`,
 * so the example source is exactly the code that runs — and it provably uses
 * only the Safe Skill API (see the `scanForUnsafeCode` test).
 *
 * Each built-in also carries a {@link SelfTest}: a server-free dry-run against a
 * {@link MockSkillContext} that executes the skill, runs an appropriate verifier,
 * and evaluates the promotion gate. `skills:test` drives these.
 */

import type { ProtectionEvent } from "../../safety/protectionService.js";
import { ProtectionService } from "../../safety/protectionService.js";
import type { ProtectedRegion } from "../../safety/regions.js";
import type { Bounds } from "../../types/index.js";
import {
  verifyBasicHouse,
  verifyBlockPlaced,
  verifyInventoryCount,
  verifyReachedRegion,
  type VerificationInput,
  type Verifier,
  type VerifierResult,
} from "../../verify/index.js";
import type { SkillEntry } from "../context.js";
import { MockSkillContext } from "../mockContext.js";
import { MockWorld } from "../mockWorld.js";
import {
  evaluatePromotion,
  type PromotionDecision,
} from "../promotion.js";
import { buildSkill } from "../storage.js";
import type { SkillArtifact, NewSkillInput } from "../types.js";
import {
  buildSimpleBoxHouseSkill,
  craftItemSkill,
  gatherBlockSkill,
  navigateToSkill,
  placeBlockLineSkill,
  verifyBasicHouseSkill,
  verifyInventoryCountSkill,
} from "./implementations.js";

/** Stable creation timestamp so built-in metadata is deterministic. */
const BUILTIN_TS = Date.UTC(2026, 5, 23);

/** Render a function as a default-exported skill body (the stored source). */
function sourceOf(fn: (...args: never[]) => unknown): string {
  return `export default ${fn.toString()}\n`;
}

/** Build an approved built-in artifact from a partial input + its function. */
function builtin(
  input: Omit<NewSkillInput, "implementation" | "status"> & {
    fn: (...args: never[]) => unknown;
  },
): SkillArtifact {
  const { fn, ...rest } = input;
  return buildSkill(
    { ...rest, implementation: sourceOf(fn), status: "approved" },
    BUILTIN_TS,
  );
}

// --- artifacts -------------------------------------------------------------

export const BUILTIN_SKILLS: readonly SkillArtifact[] = [
  builtin({
    id: "gather_block",
    name: "gather_block",
    description: "Harvest a quantity of a block, skipping protected/base blocks.",
    fn: gatherBlockSkill,
    goalSchema: {
      description: "Gather count of blockName",
      parameters: { blockName: "string", count: "number" },
    },
    successVerifier: "inventory contains >= count blockName (verifyInventoryCount)",
    preconditions: ["a suitable tool is equipped for the block"],
    requiredTools: [],
    examples: [{ goal: "gather 16 oak logs", params: { blockName: "oak_log", count: 16 } }],
    tags: ["gather", "resource"],
  }),
  builtin({
    id: "craft_item",
    name: "craft_item",
    description: "Craft a quantity of an item from available ingredients.",
    fn: craftItemSkill,
    goalSchema: {
      description: "Craft count of itemName",
      parameters: { itemName: "string", count: "number" },
    },
    successVerifier: "inventory contains >= count itemName (verifyInventoryCount)",
    preconditions: ["required ingredients are in the inventory"],
    examples: [{ goal: "craft 4 oak planks", params: { itemName: "oak_planks", count: 1 } }],
    tags: ["craft"],
  }),
  builtin({
    id: "navigate_to",
    name: "navigate_to",
    description: "Walk to a target position (digging helpers are protection-checked).",
    fn: navigateToSkill,
    goalSchema: {
      description: "Navigate to (x,y,z)",
      parameters: { x: "number", y: "number", z: "number" },
    },
    successVerifier: "bot position is within the target region (verifyReachedRegion)",
    examples: [{ goal: "go to spawn", params: { x: 0, y: 64, z: 0 } }],
    tags: ["navigation"],
  }),
  builtin({
    id: "place_block_line",
    name: "place_block_line",
    description: "Lay a straight line of blocks, skipping protected cells.",
    fn: placeBlockLineSkill,
    goalSchema: {
      description: "Place length blocks from start along axis",
      parameters: { blockName: "string", start: "Position", axis: "x|y|z", length: "number" },
    },
    successVerifier: "the expected block exists at each non-protected cell (verifyBlockPlaced)",
    preconditions: ["enough of blockName in the inventory"],
    requiredItems: [],
    examples: [
      { goal: "place a 5-long cobblestone line", params: { blockName: "cobblestone", start: { x: 0, y: 64, z: 0 }, axis: "x", length: 5 } },
    ],
    tags: ["build"],
  }),
  builtin({
    id: "build_simple_box_house",
    name: "build_simple_box_house",
    description: "Build a small enclosed house: walls, roof, door, light, utility block.",
    fn: buildSimpleBoxHouseSkill,
    goalSchema: {
      description: "Build a box house at origin with given dimensions",
      parameters: { origin: "Position", width: "number", depth: "number", height: "number" },
    },
    successVerifier: "the bounds contain a basic enclosed house (verifyBasicHouse)",
    preconditions: ["building materials in the inventory", "a flat-enough site"],
    examples: [{ goal: "build a small starter house", params: { origin: { x: 0, y: 64, z: 0 }, width: 5, depth: 5, height: 3 } }],
    tags: ["build", "shelter"],
  }),
  builtin({
    id: "verify_inventory_count",
    name: "verify_inventory_count",
    description: "Report whether the inventory holds at least count of an item.",
    fn: verifyInventoryCountSkill,
    goalSchema: {
      description: "Check inventory has >= count of itemName",
      parameters: { itemName: "string", count: "number" },
    },
    successVerifier: "self-reported success matches the inventory (verifyInventoryCount)",
    examples: [{ goal: "do I have 16 oak logs?", params: { itemName: "oak_log", count: 16 } }],
    tags: ["verify"],
  }),
  builtin({
    id: "verify_basic_house",
    name: "verify_basic_house",
    description: "Scan a cuboid and report presence of basic house essentials.",
    fn: verifyBasicHouseSkill,
    goalSchema: {
      description: "Check the bounds contain a basic house",
      parameters: { bounds: "Bounds" },
    },
    successVerifier: "the bounds contain a basic enclosed house (verifyBasicHouse)",
    examples: [{ goal: "is this a house?", params: { bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 6, y: 70, z: 6 } } } }],
    tags: ["verify", "shelter"],
  }),
];

const BY_ID = new Map(BUILTIN_SKILLS.map((s) => [s.id, s]));

/** Look up a built-in skill by id. */
export function builtinById(id: string): SkillArtifact | undefined {
  return BY_ID.get(id);
}

/**
 * The executable function behind each built-in, keyed by skill id. This is how
 * the (mock) skill runner invokes a selected built-in in-process during a
 * dry-run: it calls the real {@link SkillEntry} against a {@link MockSkillContext}
 * rather than evaluating the stored source string (which would need a sandbox /
 * the live executor). Keep this in sync with {@link BUILTIN_SKILLS}.
 */
export const BUILTIN_IMPL_BY_ID: Readonly<Record<string, SkillEntry>> = {
  gather_block: gatherBlockSkill as SkillEntry,
  craft_item: craftItemSkill as SkillEntry,
  navigate_to: navigateToSkill as SkillEntry,
  place_block_line: placeBlockLineSkill as SkillEntry,
  build_simple_box_house: buildSimpleBoxHouseSkill as SkillEntry,
  verify_inventory_count: verifyInventoryCountSkill as SkillEntry,
  verify_basic_house: verifyBasicHouseSkill as SkillEntry,
};

/** Look up the executable function for a built-in skill id. */
export function builtinImpl(id: string): SkillEntry | undefined {
  return BUILTIN_IMPL_BY_ID[id];
}

// --- self-tests ------------------------------------------------------------

/** Outcome of a built-in self-test: what ran, the verdict, and promotability. */
export interface SelfTestResult {
  skillId: string;
  ran: boolean;
  output?: Record<string, unknown> | void;
  verification: VerifierResult;
  protectionEvents: ProtectionEvent[];
  /** Promotion decision evaluated as if the skill were a fresh draft candidate. */
  promotion: PromotionDecision;
  notes?: string;
}

export type SelfTest = () => Promise<SelfTestResult>;

/** Assemble verifier evidence from a context's post-run state. */
async function inputFrom(
  ctx: MockSkillContext,
  events: ProtectionEvent[],
  extra: Partial<VerificationInput> = {},
): Promise<VerificationInput> {
  return {
    inventory: await ctx.getInventory(),
    world: ctx.world,
    position: await ctx.getPosition(),
    dimension: await ctx.getDimension(),
    protectionEvents: events,
    ...extra,
  };
}

/** Evaluate promotion against a fresh-draft clone of the skill. */
function promoteAsDraft(
  skillId: string,
  verification: VerifierResult,
  events: ProtectionEvent[],
): PromotionDecision {
  const skill = builtinById(skillId)!;
  return evaluatePromotion(
    { ...skill, status: "draft" },
    { verification, protectionEvents: events },
  );
}

async function finish(
  skillId: string,
  ctx: MockSkillContext,
  events: ProtectionEvent[],
  verifier: Verifier,
  output: Record<string, unknown> | void,
  extra: Partial<VerificationInput> = {},
): Promise<SelfTestResult> {
  const verification = await verifier.verify(await inputFrom(ctx, events, extra));
  return {
    skillId,
    ran: true,
    output,
    verification,
    protectionEvents: events,
    promotion: promoteAsDraft(skillId, verification, events),
  };
}

function newCtx(opts: {
  events: ProtectionEvent[];
  regions?: ProtectedRegion[];
  world?: MockWorld;
  position?: { x: number; y: number; z: number };
  inventory?: Record<string, number>;
  recipes?: ConstructorParameters<typeof MockSkillContext>[0]["recipes"];
  searchRadius?: number;
}): MockSkillContext {
  const protection = new ProtectionService({
    ...(opts.regions ? { regions: opts.regions } : {}),
    recordEvent: (e) => opts.events.push(e),
  });
  return new MockSkillContext({
    protection,
    world: opts.world ?? new MockWorld(),
    ...(opts.position ? { position: opts.position } : {}),
    ...(opts.inventory ? { inventory: opts.inventory } : {}),
    ...(opts.recipes ? { recipes: opts.recipes } : {}),
    ...(opts.searchRadius ? { searchRadius: opts.searchRadius } : {}),
  });
}

/** Self-test harnesses, keyed by skill id. */
export const BUILTIN_SELF_TESTS: Record<string, SelfTest> = {
  gather_block: async () => {
    const events: ProtectionEvent[] = [];
    const world = new MockWorld({
      blocks: {
        "50,64,50": "oak_log",
        "50,65,50": "oak_log",
        "50,66,50": "oak_log",
        "50,67,50": "oak_leaves",
      },
    });
    const ctx = newCtx({ events, world, position: { x: 50, y: 64, z: 50 }, searchRadius: 50 });
    const output = await gatherBlockSkill(ctx, { blockName: "oak_log", count: 3 });
    return finish("gather_block", ctx, events, verifyInventoryCount("oak_log", 3), output);
  },

  craft_item: async () => {
    const events: ProtectionEvent[] = [];
    const ctx = newCtx({
      events,
      inventory: { oak_log: 2 },
      recipes: { oak_planks: { inputs: { oak_log: 1 }, output: 4 } },
    });
    const output = await craftItemSkill(ctx, { itemName: "oak_planks", count: 1 });
    return finish("craft_item", ctx, events, verifyInventoryCount("oak_planks", 4), output);
  },

  navigate_to: async () => {
    const events: ProtectionEvent[] = [];
    const ctx = newCtx({ events });
    const output = await navigateToSkill(ctx, { x: 10, y: 64, z: 10 });
    const region: Bounds = { min: { x: 8, y: 60, z: 8 }, max: { x: 12, y: 68, z: 12 } };
    return finish("navigate_to", ctx, events, verifyReachedRegion(region), output);
  },

  place_block_line: async () => {
    const events: ProtectionEvent[] = [];
    const ctx = newCtx({ events, inventory: { stone: 5 } });
    const output = await placeBlockLineSkill(ctx, {
      blockName: "stone",
      start: { x: 20, y: 64, z: 20 },
      axis: "x",
      length: 3,
    });
    return finish(
      "place_block_line",
      ctx,
      events,
      verifyBlockPlaced({ x: 21, y: 64, z: 20 }, "stone"),
      output,
    );
  },

  build_simple_box_house: async () => {
    const events: ProtectionEvent[] = [];
    const ctx = newCtx({ events });
    const output = (await buildSimpleBoxHouseSkill(ctx, {
      origin: { x: 0, y: 64, z: 0 },
      width: 5,
      depth: 5,
      height: 3,
    })) as { bounds: Bounds };
    return finish("build_simple_box_house", ctx, events, verifyBasicHouse(output.bounds), output);
  },

  verify_inventory_count: async () => {
    const events: ProtectionEvent[] = [];
    const ctx = newCtx({ events, inventory: { oak_log: 5 } });
    const output = await verifyInventoryCountSkill(ctx, { itemName: "oak_log", count: 3 });
    return finish("verify_inventory_count", ctx, events, verifyInventoryCount("oak_log", 3), output);
  },

  verify_basic_house: async () => {
    const events: ProtectionEvent[] = [];
    const ctx = newCtx({ events });
    const built = (await buildSimpleBoxHouseSkill(ctx, {
      origin: { x: 0, y: 64, z: 0 },
      width: 5,
      depth: 5,
      height: 3,
    })) as { bounds: Bounds };
    const output = await verifyBasicHouseSkill(ctx, { bounds: built.bounds });
    return finish("verify_basic_house", ctx, events, verifyBasicHouse(built.bounds), output);
  },
};

/** Run a built-in's self-test, or null if the id has no registered test. */
export function runSelfTest(skillId: string): Promise<SelfTestResult> | null {
  const test = BUILTIN_SELF_TESTS[skillId];
  return test ? test() : null;
}
