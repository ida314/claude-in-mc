/**
 * The Safe Skill API.
 *
 * {@link SkillContext} is the ENTIRE surface a generated skill is allowed to
 * touch. It is deliberately small, typed, and free of any raw capability: no
 * Mineflayer bot, no `fs`/`process`/network, no `eval`, no dynamic import. A
 * skill receives a `SkillContext` and nothing else, so it cannot reach the host
 * even if it wanted to.
 *
 * Every method that can break, replace, or place blocks routes through the
 * {@link import("../safety/protectionService.js").ProtectionService} BEFORE
 * touching the world, and fails closed when safety is uncertain. That guarantee
 * lives in the implementations (see {@link import("./mockContext.js")} and the
 * live {@link import("../live/liveContext.js").LiveSkillContext}), not in the
 * skill — a skill physically cannot opt out.
 */

import type {
  Bounds,
  Dimension,
  InventorySummary,
  Position,
} from "../types/index.js";
import type { WorldView } from "../safety/protectionService.js";

/** One block placement in a blueprint: put `blockName` at `position`. */
export interface BlueprintBlock {
  position: Position;
  blockName: string;
}

/** A declarative structure to build. The executor places blocks safely. */
export interface Blueprint {
  /** Optional human-readable name for logs. */
  name?: string;
  blocks: BlueprintBlock[];
}

/** A position skipped during a destructive op, with the reason it was spared. */
export interface SkippedBlock {
  position: Position;
  blockName?: string;
  reason: string;
}

/** Result of {@link SkillContext.gatherBlock}. */
export interface GatherResult {
  /** How many blocks were actually harvested. */
  gathered: number;
  /** Positions that were harvested. */
  positions: Position[];
  /** Candidates skipped (protected, adjacent to a build, not a natural tree). */
  skipped: SkippedBlock[];
  /** Guidance when nothing safe could be gathered. */
  suggestion?: string;
}

/** Result of {@link SkillContext.buildBlueprint}. */
export interface BuildResult {
  /** Positions where a block was placed. */
  placed: Position[];
  /** Protected blocks the builder refused to clear (build did not overwrite). */
  skippedProtected: SkippedBlock[];
}

/** Result of {@link SkillContext.clearArea}. */
export interface ClearResult {
  /** Positions that were broken/cleared. */
  cleared: Position[];
  /** Protected blocks the clear refused to break (left intact), with reasons. */
  skipped: SkippedBlock[];
}

/** Result of {@link SkillContext.scanArea}: aggregated counts within bounds. */
export interface ScanResult {
  bounds: Bounds;
  /** Block id → count within the bounds. */
  blocks: Record<string, number>;
  /** Entity type → count within the bounds. */
  entities: Record<string, number>;
}

/** A condition the bot can wait on (e.g. "smelting done", "daytime"). */
export type WaitCondition = () => boolean | Promise<boolean>;

/**
 * The restricted, typed API a generated skill may call. Implemented by the
 * mock context (tests/dry-runs) and by the live Mineflayer executor
 * ({@link import("../live/liveContext.js").LiveSkillContext}). All methods are
 * async because the live versions perform real, time-consuming actions.
 */
export interface SkillContext {
  // --- perception (read-only) ---------------------------------------------
  getInventory(): Promise<InventorySummary>;
  getPosition(): Promise<Position>;
  getHealth(): Promise<number>;
  getHunger(): Promise<number>;
  getDimension(): Promise<Dimension>;
  findNearbyBlocks(
    blockName: string,
    radius: number,
    limit: number,
  ): Promise<Position[]>;
  scanArea(bounds: Bounds): Promise<ScanResult>;

  // --- movement (non-destructive unless it digs/places, which is guarded) --
  navigateTo(position: Position): Promise<void>;

  // --- world mutation (ALWAYS protection-checked, fail-closed) -------------
  gatherBlock(blockName: string, count: number): Promise<GatherResult>;
  /**
   * Break every block within `bounds`, EXCEPT protected ones. Terrain-clearing
   * must skip protected blocks/regions and report the skipped positions; it
   * fails closed on uncertainty exactly like the other destructive methods.
   */
  clearArea(bounds: Bounds): Promise<ClearResult>;
  craftItem(itemName: string, count: number): Promise<void>;
  smeltItem(itemName: string, count: number): Promise<void>;
  equipBestTool(blockName: string): Promise<void>;
  placeBlock(blockName: string, position: Position): Promise<void>;
  buildBlueprint(blueprint: Blueprint): Promise<BuildResult>;

  // --- control / IO --------------------------------------------------------
  waitFor(condition: WaitCondition, timeoutMs: number): Promise<void>;
  say(message: string): Promise<void>;
  logObservation(message: string): Promise<void>;
}

/**
 * A {@link SkillContext} that also exposes a read-only {@link WorldView}, so the
 * run loop can hand the post-action world to the verifier uniformly. Both the
 * mock context (over a {@link import("./mockWorld.js").MockWorld}) and the live
 * context (over the bot adapter) satisfy it; the loop is written against this
 * type and never cares which backend it is driving.
 */
export interface ExecutionContext extends SkillContext {
  readonly world: WorldView;
}

/**
 * The signature every generated skill's `implementation.ts` must satisfy: a
 * default-exported async function that receives ONLY a {@link SkillContext}
 * plus plain JSON params. No other ambient capability is in scope.
 */
export type SkillEntry = (
  ctx: SkillContext,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown> | void>;

/**
 * The structured goal handed to a generated skill's `runSkill`. It carries the
 * subgoal text plus the machine-usable parameters/criteria the planner emitted,
 * and nothing else — like {@link SkillContext}, it is free of ambient capability.
 */
export interface SkillGoal {
  /** Human-readable goal/subgoal description. */
  description: string;
  /** Machine-usable parameters (from the subgoal's success criteria). */
  params: Record<string, unknown>;
  /** Optional explicit success criteria the verifier will check. */
  successCriteria?: Record<string, unknown>;
}

/**
 * The structured result a generated skill returns. Generated skills declare
 * their own success/summary; deterministic verification still has the final say
 * on whether the subgoal is considered met.
 */
export interface SkillResult {
  success: boolean;
  summary: string;
  observations?: string[];
  data?: Record<string, unknown>;
}

/**
 * The contract a generated skill's source must satisfy:
 *
 *   export async function runSkill(ctx: SkillContext, goal: SkillGoal): Promise<SkillResult>
 *
 * The function receives ONLY the typed {@link SkillContext} and a plain
 * {@link SkillGoal}; it has no access to the bot, the process, the filesystem,
 * the network, or any other host capability. The sandbox enforces this at
 * execution time; static validation enforces it before the code is ever run.
 */
export type RunSkill = (ctx: SkillContext, goal: SkillGoal) => Promise<SkillResult>;
