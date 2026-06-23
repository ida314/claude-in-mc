/**
 * Safe pathfinder movement configuration.
 *
 * mineflayer-pathfinder will, by default, BREAK and PLACE blocks to reach a
 * goal (digging through walls, pillaring up with scaffolding). On a world with
 * a player base that is unacceptable: the pathfinder could tunnel straight
 * through someone's house, and a "navigate" would silently grief.
 *
 * Our guarantee (Run 7 spec): the pathfinder must never break blocks, and any
 * movement that would need to dig/place must FAIL rather than damage protected
 * or uncertain terrain. We get that by disabling block-breaking and scaffolding
 * outright, so the pathfinder only ever uses pre-existing safe paths; if none
 * exists it reports the goal unreachable (a pathfinding failure the caller
 * surfaces, never a license to dig).
 *
 * `configureSafeMovements` is a pure mutator over a `Movements`-shaped object so
 * it can be unit-tested without a live bot or the pathfinder plugin loaded.
 */

/**
 * The subset of mineflayer-pathfinder `Movements` flags we pin for safety. We
 * type it structurally (not via the plugin's types) so this module — and its
 * test — never need the optional dependency installed.
 */
export interface SafeMovementsShape {
  /** Master switch: may the pathfinder break blocks to make a path? */
  canDig?: boolean;
  /** May it open doors/gates (touching player infrastructure)? */
  canOpenDoors?: boolean;
  /** Blocks it is allowed to place as scaffolding (empty = never place). */
  scafoldingBlocks?: unknown[];
  /** Avoid standing under gravity-affected blocks. */
  dontMineUnderFallingBlock?: boolean;
  /** Disallow risky 1x1 pillar towers. */
  allow1by1towers?: boolean;
  /** Parkour jumps are non-destructive, so they stay allowed by default. */
  allowParkour?: boolean;
  /** Don't path through liquids by default (avoids drowning/lava). */
  allowSprinting?: boolean;
  /** Extra cost so even "free" digs are never preferred (belt-and-braces). */
  digCost?: number;
  /** Block ids the pathfinder must never break (kept empty + canDig=false). */
  blocksCantBreak?: Set<number>;
}

/** The flags `configureSafeMovements` enforces, exported for documentation/tests. */
export const SAFE_MOVEMENT_FLAGS = {
  canDig: false,
  canOpenDoors: false,
  allow1by1towers: false,
  dontMineUnderFallingBlock: true,
} as const;

/**
 * Mutate a `Movements` object in place into the no-griefing profile and return
 * it. After this call the pathfinder will neither break nor place blocks: it
 * can only walk/jump over terrain that is already traversable, and will report
 * a goal unreachable instead of tunneling toward it.
 */
export function configureSafeMovements<T extends SafeMovementsShape>(movements: T): T {
  movements.canDig = false;
  movements.canOpenDoors = false;
  movements.dontMineUnderFallingBlock = true;
  movements.allow1by1towers = false;
  // Never place scaffolding — placing a player block to pillar up is a mutation
  // we refuse during navigation.
  movements.scafoldingBlocks = [];
  // Make digging astronomically expensive too, so no future flag flip silently
  // re-enables a "cheap" tunnel.
  movements.digCost = Number.POSITIVE_INFINITY;
  return movements;
}
