/**
 * World-protection safety guard (baseline).
 *
 * The framework must be safe for long-running use in survival worlds by
 * default: it must not grief, dismantle, mine, clear, or path through user
 * bases or protected builds unless explicitly configured for a disposable
 * test world. Every destructive action MUST be cleared through this guard
 * before the executor performs it.
 *
 * Phase 1 ships the decision logic and the protected-region model; the
 * executor that calls `assertActionAllowed` lands in a later phase.
 */

import type { Config } from "../config/index.js";
import type { Bounds, Position } from "../types/index.js";

/** A named region the agent must not damage or path destructively through. */
export interface ProtectedRegion {
  name: string;
  dimension: "overworld" | "nether" | "end";
  bounds: Bounds;
  /** Optional note (e.g. "main base", "spawn build"). */
  note?: string;
}

/** Kinds of actions the guard reasons about. */
export type ActionKind =
  | "move" // pathing / travel
  | "place" // placing blocks
  | "break" // breaking/mining blocks
  | "use" // interacting (chests, buttons)
  | "attack"; // attacking entities

/** Actions that can damage or alter a protected build. */
const DESTRUCTIVE: ReadonlySet<ActionKind> = new Set(["break", "attack"]);

export interface ProposedAction {
  kind: ActionKind;
  /** World position the action targets. */
  target: Position;
  dimension: "overworld" | "nether" | "end";
  /** Human-readable description for audit logs. */
  description?: string;
}

export interface GuardDecision {
  allowed: boolean;
  /** Region that triggered the block, if any. */
  region?: ProtectedRegion;
  reason: string;
}

function contains(b: Bounds, p: Position): boolean {
  return (
    p.x >= b.min.x &&
    p.x <= b.max.x &&
    p.y >= b.min.y &&
    p.y <= b.max.y &&
    p.z >= b.min.z &&
    p.z <= b.max.z
  );
}

/**
 * The world-protection guard. Construct it with the active config and the set
 * of protected regions, then route every proposed destructive action through
 * {@link evaluate} (or {@link assertActionAllowed}).
 */
export class WorldGuard {
  constructor(
    private readonly config: Config,
    private readonly regions: ProtectedRegion[] = [],
  ) {}

  /** Find the first protected region containing a point in a dimension. */
  private regionAt(
    p: Position,
    dimension: ProposedAction["dimension"],
  ): ProtectedRegion | undefined {
    return this.regions.find(
      (r) => r.dimension === dimension && contains(r.bounds, p),
    );
  }

  /** Decide whether an action may proceed. Pure; never performs the action. */
  evaluate(action: ProposedAction): GuardDecision {
    const protectionOff = !this.config.safety.worldProtection;
    const override = this.config.safety.allowDestructiveProtectedActions;

    // Non-destructive actions are always allowed by the guard (movement and
    // placement are filtered elsewhere; the guard's job is preventing damage).
    if (!DESTRUCTIVE.has(action.kind)) {
      return { allowed: true, reason: `${action.kind} is non-destructive` };
    }

    const region = this.regionAt(action.target, action.dimension);
    if (!region) {
      return { allowed: true, reason: "target is outside any protected region" };
    }

    // Target is inside a protected region and the action is destructive.
    if (override) {
      return {
        allowed: true,
        region,
        reason: `ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS=true — permitted in "${region.name}" (disposable-world mode)`,
      };
    }
    if (protectionOff) {
      return {
        allowed: true,
        region,
        reason: `ENABLE_WORLD_PROTECTION=false — no protection enforced for "${region.name}"`,
      };
    }
    return {
      allowed: false,
      region,
      reason: `Blocked: ${action.kind} inside protected region "${region.name}"`,
    };
  }

  /** Throw {@link SafetyViolationError} if the action is not allowed. */
  assertActionAllowed(action: ProposedAction): GuardDecision {
    const decision = this.evaluate(action);
    if (!decision.allowed) throw new SafetyViolationError(decision);
    return decision;
  }
}

/** Raised when a destructive action is blocked by the world guard. */
export class SafetyViolationError extends Error {
  readonly decision: GuardDecision;
  constructor(decision: GuardDecision) {
    super(decision.reason);
    this.name = "SafetyViolationError";
    this.decision = decision;
  }
}
