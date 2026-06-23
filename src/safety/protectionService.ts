/**
 * ProtectionService — the anti-griefing safety layer.
 *
 * This sits BELOW the LLM, inside the execution API. The block-breaking and
 * block-placing functions themselves refuse unsafe actions; safety is never
 * "the model remembering not to break the base". Every destructive action —
 * mining, chopping, clearing, collecting, replacing, path-digging, schematic
 * prep, escape digging, and any Baritone-backed mining/pathing — must be
 * cleared through {@link ProtectionService.canBreakBlock} /
 * {@link ProtectionService.canPlaceBlock} before the executor performs it.
 *
 * Default behavior is FAIL-CLOSED: if the service is uncertain whether a block
 * is safe to break, it is not broken. Protection is enabled by default and can
 * only be disabled with BOTH a config allowance and an explicit per-run option.
 */

import type { Bounds, Dimension, Position } from "../types/index.js";
import {
  isBaseMarker,
  isLeaf,
  isLog,
  isProtectedBlockType,
  isWoodLike,
  normalizeBlockName,
} from "./blocks.js";
import {
  findRegionAt,
  regionsOverlappingBounds,
  type ProtectedRegion,
} from "./regions.js";

/** Confidence in a decision. Anything not "certain" fails closed. */
export type Confidence = "certain" | "uncertain";

export interface BreakDecision {
  allowed: boolean;
  reason: string;
  matchedRegion?: string;
  matchedRule?: string;
  confidence: Confidence;
}

export interface PlaceDecision {
  allowed: boolean;
  reason: string;
  matchedRegion?: string;
  matchedRule?: string;
  confidence: Confidence;
}

/** Minimal block identity the executor passes in. */
export interface BlockRef {
  /** Block id, e.g. "oak_log" or "minecraft:chest". */
  name?: string | null;
  /** World position of the block. */
  position?: Position | null;
}

/** Read-only window into the world the executor provides for heuristics. */
export interface WorldView {
  /** Return the block at a position, or null/undefined if unknown/unloaded. */
  blockAt(pos: Position): BlockRef | null | undefined;
}

/** Per-call context attached to decisions and protection events. */
export interface ActionContext {
  dimension: Dimension;
  /** What the executor is doing, e.g. "mining" | "chopping" | "path_dig". */
  action?: string;
  goalId?: string;
  subgoalId?: string;
  /** Optional world view enabling adjacency / natural-tree heuristics. */
  view?: WorldView;
}

/** A persisted record of a protection-relevant decision. */
export interface ProtectionEvent {
  timestamp: string;
  decision: "denied" | "allowed_by_override" | "allowed_protection_off";
  action: "break" | "place";
  /** The executor's high-level action label, if provided. */
  actionLabel?: string;
  position: Position;
  blockType?: string;
  reason: string;
  matchedRegion?: string;
  matchedRule?: string;
  confidence: Confidence;
  goalId?: string;
  subgoalId?: string;
}

export interface ProtectionServiceOptions {
  regions?: ProtectedRegion[];
  /** Overrides/extends the built-in default protected block types. */
  protectedBlockTypes?: string[];
  /** From config (ENABLE_WORLD_PROTECTION). Defaults to true (fail-safe). */
  worldProtectionEnabled?: boolean;
  /** From config (ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS). One of two keys. */
  overrideConfigAllowed?: boolean;
  /** From an explicit per-run option. The other of two keys. */
  overrideRunRequested?: boolean;
  /** Sink for denied/bypassed events (e.g. per-run JSONL writer). */
  recordEvent?: (event: ProtectionEvent) => void;
}

/** The 26 surrounding cells (faces + edges + corners). */
function surroundingOffsets(): Position[] {
  const out: Position[] = [];
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        out.push({ x: dx, y: dy, z: dz });
      }
  return out;
}
const SURROUNDING_OFFSETS = surroundingOffsets();

function add(a: Position, b: Position): Position {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

/**
 * Look at the 26 cells around `pos` for a base-marker block. Conservative on
 * purpose: a tree hugging a fenced/torched/chest-lined build is left alone.
 */
export function findAdjacentBaseMarker(
  pos: Position,
  view: WorldView,
): { marker: string; at: Position } | undefined {
  for (const off of SURROUNDING_OFFSETS) {
    const at = add(pos, off);
    const block = view.blockAt(at);
    if (block?.name && isBaseMarker(block.name)) {
      return { marker: normalizeBlockName(block.name), at };
    }
  }
  return undefined;
}

/**
 * Heuristic: does this log look like part of a naturally generated tree?
 * We want connected leaves and/or a vertical log column, and no base markers
 * nearby. Used to *prefer* wild trees over anything that might be a build.
 */
export function looksLikeNaturalTree(pos: Position, view: WorldView): boolean {
  if (findAdjacentBaseMarker(pos, view)) return false;

  let leaves = 0;
  for (const off of SURROUNDING_OFFSETS) {
    const block = view.blockAt(add(pos, off));
    if (block?.name && isLeaf(block.name)) leaves++;
  }

  const above = view.blockAt(add(pos, { x: 0, y: 1, z: 0 }));
  const below = view.blockAt(add(pos, { x: 0, y: -1, z: 0 }));
  const inLogColumn =
    (!!above?.name && isLog(above.name)) || (!!below?.name && isLog(below.name));

  // Natural if it has connected foliage or is part of a trunk column.
  return leaves > 0 || inLogColumn;
}

export class ProtectionService {
  private readonly regions: ProtectedRegion[];
  private readonly protectedBlockTypes: string[] | undefined;
  private readonly worldProtectionEnabled: boolean;
  private readonly overrideActive: boolean;
  private readonly recordEvent: ((event: ProtectionEvent) => void) | undefined;

  constructor(opts: ProtectionServiceOptions = {}) {
    this.regions = opts.regions ?? [];
    this.protectedBlockTypes = opts.protectedBlockTypes;
    this.worldProtectionEnabled = opts.worldProtectionEnabled ?? true;
    // Two-key override: BOTH config and the explicit run option are required.
    this.overrideActive =
      (opts.overrideConfigAllowed ?? false) &&
      (opts.overrideRunRequested ?? false);
    this.recordEvent = opts.recordEvent;
  }

  /** True when protection is bypassed (disposable-world mode). */
  get protectionDisabled(): boolean {
    return this.overrideActive || !this.worldProtectionEnabled;
  }

  /** Why protection is bypassed, for the run log. */
  private get bypassDecision(): ProtectionEvent["decision"] {
    return this.overrideActive ? "allowed_by_override" : "allowed_protection_off";
  }

  /** Is a world position inside any protected region for that dimension? */
  isPositionProtected(position: Position, dimension: Dimension): boolean {
    return findRegionAt(this.regions, position, dimension) !== undefined;
  }

  /** Is this block id one of the protected block families? */
  isBlockTypeProtected(blockName: string): boolean {
    return isProtectedBlockType(blockName, this.protectedBlockTypes);
  }

  /**
   * Protected regions that overlap a cuboid in `dimension`. Used to check a
   * coordinate-bounded task (e.g. a Baritone #mine/#build area) against
   * protected regions BEFORE delegating it to an opaque backend.
   */
  regionsOverlapping(bounds: Bounds, dimension: Dimension): ProtectedRegion[] {
    return regionsOverlappingBounds(this.regions, bounds, dimension);
  }

  /**
   * Decide whether the executor may break `block`. Fail-closed: a block with
   * no known id or position is never broken.
   */
  canBreakBlock(block: BlockRef, context: ActionContext): BreakDecision {
    const name = block.name ? normalizeBlockName(block.name) : "";
    const pos = block.position ?? undefined;

    // Fail closed on missing identity — we cannot reason, so we do not break.
    if (!name || !pos) {
      const decision: BreakDecision = {
        allowed: false,
        reason:
          "Uncertain: block id or position unavailable — failing closed (not breaking).",
        confidence: "uncertain",
      };
      this.emit("break", decision, pos ?? { x: 0, y: 0, z: 0 }, name, context);
      return decision;
    }

    const region = findRegionAt(this.regions, pos, context.dimension);
    const typeProtected = this.isBlockTypeProtected(name);

    if (region || typeProtected) {
      const matchedRule = typeProtected
        ? `protected_block_type:${name}`
        : "protected_region";
      const reason = typeProtected
        ? `Block "${name}" is a protected block type (likely player infrastructure).`
        : `Position is inside protected region "${region?.name}".`;
      return this.resolveProtected("break", reason, matchedRule, region?.name, pos, name, context);
    }

    // Extra anti-grief heuristic for wood: never chop wood touching a build.
    if (isWoodLike(name) && context.view) {
      const marker = findAdjacentBaseMarker(pos, context.view);
      if (marker) {
        const matchedRule = `adjacent_to_base_block:${marker.marker}`;
        const reason = `Wood at this position borders a base block ("${marker.marker}") — likely part of a player build.`;
        return this.resolveProtected("break", reason, matchedRule, undefined, pos, name, context);
      }
    }

    return {
      allowed: true,
      reason: "No protected region, protected block type, or adjacent base markers.",
      confidence: "certain",
    };
  }

  /**
   * Decide whether the executor may place `blockName` at `position`. Placing
   * inside a protected region is denied by default (it can grief a build).
   */
  canPlaceBlock(
    position: Position | null | undefined,
    blockName: string,
    context: ActionContext,
  ): PlaceDecision {
    if (!position) {
      const decision: PlaceDecision = {
        allowed: false,
        reason: "Uncertain: target position unavailable — failing closed (not placing).",
        confidence: "uncertain",
      };
      this.emit("place", decision, { x: 0, y: 0, z: 0 }, blockName, context);
      return decision;
    }

    const region = findRegionAt(this.regions, position, context.dimension);
    if (region) {
      const reason = `Placing inside protected region "${region.name}" is not allowed.`;
      return this.resolveProtected(
        "place",
        reason,
        "protected_region",
        region.name,
        position,
        blockName,
        context,
      );
    }

    return {
      allowed: true,
      reason: "Target position is outside any protected region.",
      confidence: "certain",
    };
  }

  /**
   * Shared resolution for a would-be-denied destructive action: deny when
   * protection is active, or allow-and-record when it is bypassed.
   */
  private resolveProtected(
    action: "break" | "place",
    reason: string,
    matchedRule: string,
    matchedRegion: string | undefined,
    position: Position,
    blockName: string,
    context: ActionContext,
  ): BreakDecision & PlaceDecision {
    if (this.protectionDisabled) {
      const decision = {
        allowed: true,
        reason: `${reason} Allowed because protection is bypassed (${this.bypassDecision}).`,
        matchedRule,
        ...(matchedRegion ? { matchedRegion } : {}),
        confidence: "certain" as const,
      };
      this.emit(action, decision, position, blockName, context, this.bypassDecision);
      return decision;
    }
    const decision = {
      allowed: false,
      reason,
      matchedRule,
      ...(matchedRegion ? { matchedRegion } : {}),
      confidence: "certain" as const,
    };
    this.emit(action, decision, position, blockName, context, "denied");
    return decision;
  }

  /** Build and forward a protection event to the sink, if any. */
  private emit(
    action: "break" | "place",
    decision: BreakDecision | PlaceDecision,
    position: Position,
    blockName: string,
    context: ActionContext,
    kind?: ProtectionEvent["decision"],
  ): void {
    if (!this.recordEvent) return;
    // Only record denials and protection bypasses (not routine allowances).
    const decisionKind: ProtectionEvent["decision"] =
      kind ?? (decision.allowed ? "allowed_protection_off" : "denied");
    if (decision.allowed && decisionKind !== "allowed_by_override" && decisionKind !== "allowed_protection_off") {
      return;
    }
    if (!decision.allowed && decisionKind !== "denied") return;

    const event: ProtectionEvent = {
      timestamp: new Date().toISOString(),
      decision: decisionKind,
      action,
      ...(context.action ? { actionLabel: context.action } : {}),
      position,
      ...(blockName ? { blockType: blockName } : {}),
      reason: decision.reason,
      ...(decision.matchedRegion ? { matchedRegion: decision.matchedRegion } : {}),
      ...(decision.matchedRule ? { matchedRule: decision.matchedRule } : {}),
      confidence: decision.confidence,
      ...(context.goalId ? { goalId: context.goalId } : {}),
      ...(context.subgoalId ? { subgoalId: context.subgoalId } : {}),
    };
    this.recordEvent(event);
  }

  /** Human-readable one-line explanation of a decision. */
  explainDecision(decision: BreakDecision | PlaceDecision): string {
    const verdict = decision.allowed ? "ALLOWED" : "DENIED";
    const region = decision.matchedRegion ? ` region=${decision.matchedRegion}` : "";
    const rule = decision.matchedRule ? ` rule=${decision.matchedRule}` : "";
    return `${verdict} [${decision.confidence}]${region}${rule}: ${decision.reason}`;
  }
}

/** A wood block the agent is considering harvesting. */
export interface LogCandidate {
  position: Position;
  name: string;
}

export interface HarvestSelection {
  /** Candidates that are safe AND look like natural trees. */
  harvestable: LogCandidate[];
  /** Rejected candidates, each with the deciding reason. */
  rejected: Array<{ candidate: LogCandidate; decision: BreakDecision }>;
  /** Guidance when nothing is harvestable. */
  suggestion?: string;
}

/**
 * Filter candidate logs down to ones that are safe to break (per the service)
 * AND look like naturally generated trees. Used by gather/chop skills so the
 * agent prefers wild trees and never dismantles player builds. When nothing is
 * harvestable, returns a suggestion to explore farther rather than break base
 * blocks.
 */
export function selectHarvestableLogs(
  service: ProtectionService,
  candidates: readonly LogCandidate[],
  view: WorldView,
  context: Omit<ActionContext, "view">,
): HarvestSelection {
  const harvestable: LogCandidate[] = [];
  const rejected: HarvestSelection["rejected"] = [];

  for (const candidate of candidates) {
    const decision = service.canBreakBlock(
      { name: candidate.name, position: candidate.position },
      { ...context, view },
    );
    if (!decision.allowed) {
      rejected.push({ candidate, decision });
      continue;
    }
    if (!looksLikeNaturalTree(candidate.position, view)) {
      rejected.push({
        candidate,
        decision: {
          allowed: false,
          reason:
            "Uncertain: does not look like a naturally generated tree (no connected leaves or log column) — skipping to avoid player builds.",
          matchedRule: "not_natural_tree",
          confidence: "uncertain",
        },
      });
      continue;
    }
    harvestable.push(candidate);
  }

  const selection: HarvestSelection = { harvestable, rejected };
  if (harvestable.length === 0 && candidates.length > 0) {
    selection.suggestion =
      "No safe natural trees nearby. Explore farther from your base/builds before harvesting wood.";
  }
  return selection;
}
