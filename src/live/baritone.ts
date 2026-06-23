/**
 * Optional execution-backend abstraction + a fail-closed Baritone placeholder.
 *
 * The DEFAULT backend is always the Mineflayer pathfinder ({@link MineflayerBackend}),
 * whose navigation uses the no-dig safe-movement profile and whose bulk
 * mining/building is intentionally routed back through the protection-gated Safe
 * Skill API (gatherBlock / clearArea / buildBlueprint) rather than executed
 * here. Baritone is a *future* long-range backend; this module ships only the
 * interface and a placeholder so the rest of the system can be written against
 * it, and so the safety contract is pinned down in code now.
 *
 * Baritone safety contract (enforced here):
 *  - Baritone is OFF by default (ENABLE_BARITONE_BACKEND=false) and is never the
 *    default executor even when on.
 *  - Before delegating ANY task, the task area is checked against protected
 *    regions; an overlapping area is refused (no broad #mine/#build inside
 *    protected regions). Prefer coordinate-bounded tasks OUTSIDE them.
 *  - Baritone executes opaque commands (#mine/#goto/#build) and the placeholder
 *    CANNOT enforce per-block protection inside them. Therefore destructive
 *    Baritone tasks FAIL CLOSED unless a future bridge proves block-level
 *    protection (`canEnforceBlockLevelProtection: true`).
 */

import type { Config } from "../config/index.js";
import type { Logger } from "../logger/index.js";
import type { Bounds, Dimension, Position } from "../types/index.js";
import { ActionError } from "../skills/errors.js";
import type { ProtectionService } from "../safety/protectionService.js";
import type { BotAdapter } from "./botTypes.js";

/**
 * A pluggable movement/mining/building backend. The agent's protection-gated
 * Safe API remains the source of truth for per-block safety; a backend is a
 * coarse executor the framework MAY delegate bounded, pre-cleared tasks to.
 */
export interface ExecutionBackend {
  /** Stable identifier for logs/run records. */
  readonly name: string;
  /** Whether this backend can guarantee per-block protection during digs. */
  readonly enforcesBlockLevelProtection: boolean;
  /** Walk to a position (non-destructively for safe backends). */
  navigateTo(position: Position): Promise<void>;
  /** Mine `count` of a block type within the agreed task area. */
  mineBlockType(blockName: string, count: number): Promise<void>;
  /** Build a saved schematic from a file path. */
  buildSchematic(path: string): Promise<void>;
  /** Abort any in-flight backend task. */
  cancel(): Promise<void>;
}

/** A zero-volume cuboid at a single position (for area checks on a point). */
function pointBounds(p: Position): Bounds {
  return { min: { ...p }, max: { ...p } };
}

/**
 * Refuse a Baritone task that is unsafe. Two independent gates, both fail-closed:
 *
 *  1. If the task `area` overlaps any protected region in `dimension`, refuse —
 *     Baritone must never run broad #mine/#build inside protected regions.
 *  2. If the task is destructive and the bridge cannot enforce per-block
 *     protection, refuse — an opaque #mine could chew through infrastructure.
 */
export function assertBaritoneTaskSafe(
  area: Bounds,
  dimension: Dimension,
  protection: ProtectionService,
  opts: { destructive: boolean; canEnforceBlockLevelProtection: boolean },
): void {
  const overlapping = protection.regionsOverlapping(area, dimension);
  if (overlapping.length > 0) {
    throw new ActionError(
      "PROTECTED_REGION_VIOLATION",
      `Baritone task area overlaps protected region(s): ${overlapping
        .map((r) => r.name)
        .join(", ")}. Refusing broad #mine/#build inside protected regions — ` +
        `bound the task to coordinates outside them.`,
      { action: "baritone", worldState: { area, dimension } },
    );
  }
  if (opts.destructive && !opts.canEnforceBlockLevelProtection) {
    throw new ActionError(
      "PROTECTED_BLOCK_VIOLATION",
      "Baritone cannot enforce per-block protection (it executes opaque #mine/#build " +
        "commands), so destructive Baritone tasks are disabled by default. Use the " +
        "protection-gated Safe API (gatherBlock/clearArea/buildBlueprint) instead.",
      { action: "baritone" },
    );
  }
}

/**
 * The default backend: Mineflayer pathfinder. Navigation uses the adapter's
 * no-dig safe path; bulk mining/building is NOT done here — it is deferred to
 * the protection-gated Safe API, so this backend never digs opaquely.
 */
export class MineflayerBackend implements ExecutionBackend {
  readonly name = "mineflayer-pathfinder";
  /** The safe path never digs, and bulk ops go through the per-block Safe API. */
  readonly enforcesBlockLevelProtection = true;

  constructor(private readonly adapter: BotAdapter) {}

  async navigateTo(position: Position): Promise<void> {
    await this.adapter.navigateNear(position);
  }

  mineBlockType(blockName: string, _count: number): Promise<void> {
    return Promise.reject(
      new ActionError(
        "RUNTIME_EXCEPTION",
        `Bulk mining of "${blockName}" runs through the protection-gated Safe API ` +
          `(gatherBlock/clearArea), not the raw backend — each break is cleared per block.`,
        { action: "mineBlockType" },
      ),
    );
  }

  buildSchematic(path: string): Promise<void> {
    return Promise.reject(
      new ActionError(
        "RUNTIME_EXCEPTION",
        `Schematic building ("${path}") runs through the protection-gated buildBlueprint ` +
          `Safe API, not the raw backend — each placement is cleared per block.`,
        { action: "buildSchematic" },
      ),
    );
  }

  cancel(): Promise<void> {
    // The safe pathfinder is driven per-call; nothing long-running to abort.
    return Promise.resolve();
  }
}

export interface BaritoneBackendOptions {
  protection: ProtectionService;
  dimension: Dimension;
  /**
   * Whether THIS bridge can enforce protection at the per-block level. The
   * placeholder cannot, so this defaults to false, which forces every
   * destructive task to fail closed.
   */
  canEnforceBlockLevelProtection?: boolean;
}

/**
 * Placeholder Baritone bridge. It is NOT wired to a real Baritone process; it
 * exists to pin the safety contract. Every method first runs the safety gates
 * (so the fail-closed behavior is observable/testable), then — for the
 * not-yet-implemented bridge — reports that no backend is attached.
 */
export class BaritoneBackend implements ExecutionBackend {
  readonly name = "baritone (placeholder)";
  readonly enforcesBlockLevelProtection: boolean;
  private readonly protection: ProtectionService;
  private readonly dimension: Dimension;

  constructor(opts: BaritoneBackendOptions) {
    this.protection = opts.protection;
    this.dimension = opts.dimension;
    this.enforcesBlockLevelProtection = opts.canEnforceBlockLevelProtection ?? false;
  }

  async navigateTo(position: Position): Promise<void> {
    // Pure navigation is non-destructive, but Baritone may bridge/dig to reach a
    // target; refuse if the destination sits inside a protected region.
    assertBaritoneTaskSafe(pointBounds(position), this.dimension, this.protection, {
      destructive: false,
      canEnforceBlockLevelProtection: this.enforcesBlockLevelProtection,
    });
    throw this.notAttached("navigateTo");
  }

  async mineBlockType(blockName: string, _count: number): Promise<void> {
    // Without a bounded area we treat the whole world as the task area: a broad
    // #mine. Destructive + no per-block enforcement → fail closed.
    assertBaritoneTaskSafe(WORLD_BOUNDS, this.dimension, this.protection, {
      destructive: true,
      canEnforceBlockLevelProtection: this.enforcesBlockLevelProtection,
    });
    throw this.notAttached(`mineBlockType ${blockName}`);
  }

  async buildSchematic(path: string): Promise<void> {
    assertBaritoneTaskSafe(WORLD_BOUNDS, this.dimension, this.protection, {
      destructive: true,
      canEnforceBlockLevelProtection: this.enforcesBlockLevelProtection,
    });
    throw this.notAttached(`buildSchematic ${path}`);
  }

  /**
   * Mine within an explicit cuboid. Preferred form: a coordinate-bounded task
   * outside protected regions. Still fails closed on per-block enforcement.
   */
  async mineArea(blockName: string, area: Bounds): Promise<void> {
    assertBaritoneTaskSafe(area, this.dimension, this.protection, {
      destructive: true,
      canEnforceBlockLevelProtection: this.enforcesBlockLevelProtection,
    });
    throw this.notAttached(`mineArea ${blockName}`);
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }

  private notAttached(action: string): ActionError {
    return new ActionError(
      "RUNTIME_EXCEPTION",
      `Baritone backend is a placeholder and is not attached to a Baritone process ` +
        `(action: ${action}). Use the Mineflayer backend / Safe API.`,
      { action: "baritone" },
    );
  }
}

/** A practically-unbounded cuboid standing in for "the whole world". */
const WORLD_BOUNDS: Bounds = {
  min: { x: -30_000_000, y: -64, z: -30_000_000 },
  max: { x: 30_000_000, y: 320, z: 30_000_000 },
};

export interface ExecutionBackendDeps {
  adapter: BotAdapter;
  protection: ProtectionService;
  dimension: Dimension;
  logger?: Logger;
}

/**
 * Choose the execution backend for a run. The default is ALWAYS the Mineflayer
 * pathfinder. ENABLE_BARITONE_BACKEND only surfaces a warning that the bridge is
 * a placeholder (and that destructive Baritone tasks remain fail-closed); it
 * never replaces the default executor.
 */
export function createExecutionBackend(
  config: Config,
  deps: ExecutionBackendDeps,
): ExecutionBackend {
  if (config.features.baritoneBackend) {
    deps.logger?.warn(
      "ENABLE_BARITONE_BACKEND=true, but the Baritone bridge is a placeholder that " +
        "cannot enforce per-block protection. Using the Mineflayer pathfinder; " +
        "destructive Baritone tasks remain disabled (fail-closed).",
    );
  }
  return new MineflayerBackend(deps.adapter);
}
