/**
 * Error normalization for skill execution.
 *
 * Raw exceptions from the (future) Mineflayer executor, generated skills, the
 * typechecker, the sandbox, and the verifier are messy and stringly-typed. The
 * repair loop and the planner must branch on *stable categories*, not brittle
 * message substrings, so every failure is funneled through {@link normalizeError}
 * into a {@link NormalizedError} with a fixed {@link NormalizedErrorCode} and a
 * concrete repair hint.
 *
 * This is the Run-3 error vocabulary. It is intentionally distinct from the
 * coarse planner-facing `ErrorCategory` in `src/types/index.ts`; a later phase
 * can map one onto the other.
 */

import type { Position } from "../types/index.js";

/** The closed set of normalized failure codes the framework reasons over. */
export const NORMALIZED_ERROR_CODES = [
  "PATHFINDING_FAILED",
  "BLOCK_NOT_FOUND",
  "TOOL_MISSING",
  "RECIPE_MISSING",
  "CRAFTING_FAILED",
  "INVENTORY_FULL",
  "ITEM_MISSING",
  "TIMEOUT",
  "UNSAFE_CODE",
  "TYPECHECK_FAILED",
  "RUNTIME_EXCEPTION",
  "VERIFICATION_FAILED",
  "FUZZY_GOAL_FAILED",
  "PROTECTED_REGION_VIOLATION",
  "PROTECTED_BLOCK_VIOLATION",
  "UNKNOWN",
] as const;

export type NormalizedErrorCode = (typeof NORMALIZED_ERROR_CODES)[number];

/** A normalized, classifiable failure with a recommended repair hint. */
export interface NormalizedError {
  code: NormalizedErrorCode;
  message: string;
  /** Original stack, if the source was a real Error. */
  stack?: string;
  /** The high-level action being attempted when the error occurred. */
  action?: string;
  /** Relevant world state at failure time (position, target block, etc.). */
  worldState?: Record<string, unknown>;
  /** A concrete next step the repair loop / operator can try. */
  repairHint: string;
}

/** Static repair guidance per code. Kept terse and actionable. */
const REPAIR_HINTS: Record<NormalizedErrorCode, string> = {
  PATHFINDING_FAILED:
    "Path was blocked or the goal was unreachable. Try a nearer target, clear a non-protected route, or move the bot closer before retrying.",
  BLOCK_NOT_FOUND:
    "Target block was not found in range. Increase the search radius or relocate before retrying.",
  TOOL_MISSING:
    "Required tool is not in the inventory. Craft or acquire the appropriate tool, then equip it before the action.",
  RECIPE_MISSING:
    "No known recipe for the requested item. Verify the item id, or acquire/learn the recipe (crafting table / blueprint) first.",
  CRAFTING_FAILED:
    "Crafting was attempted but did not complete. Confirm ingredients, counts, and that a crafting surface is available.",
  INVENTORY_FULL:
    "Inventory has no free slots. Drop, deposit, or smelt items to free space before gathering more.",
  ITEM_MISSING:
    "A required input item is missing or insufficient. Gather or craft the missing items, then retry.",
  TIMEOUT:
    "The operation exceeded its time budget. Break the task into smaller steps, raise the timeout, or check for a stuck condition.",
  UNSAFE_CODE:
    "Generated skill code used a forbidden API (fs/process/network/eval/dynamic import/raw bot). Regenerate using only the SkillContext API.",
  TYPECHECK_FAILED:
    "Generated skill did not typecheck. Fix the reported type errors or regenerate against the SkillContext signature.",
  RUNTIME_EXCEPTION:
    "An unexpected runtime error occurred. Inspect the stack, add guards, and regenerate or repair the failing step.",
  VERIFICATION_FAILED:
    "The success verifier reported the goal was not met. Re-examine the verifier criteria and the post-action world state.",
  FUZZY_GOAL_FAILED:
    "The fuzzy-goal judge was not satisfied. Refine the design brief or the decomposition and try again.",
  PROTECTED_REGION_VIOLATION:
    "Action targeted a protected region and was refused. Choose a target outside protected regions, or (disposable worlds only) enable the two-key override.",
  PROTECTED_BLOCK_VIOLATION:
    "Action targeted a protected block type (chest/door/redstone/...). Pick a different, non-infrastructure target.",
  UNKNOWN:
    "Could not classify the failure. Capture the raw error and surface it for manual review.",
};

/** Look up the recommended repair hint for a code. */
export function repairHintFor(code: NormalizedErrorCode): string {
  return REPAIR_HINTS[code];
}

/**
 * A typed error skills/executors can throw so normalization is lossless. The
 * code is preserved verbatim instead of being re-inferred from the message.
 */
export class ActionError extends Error {
  readonly code: NormalizedErrorCode;
  readonly action: string | undefined;
  readonly worldState: Record<string, unknown> | undefined;

  constructor(
    code: NormalizedErrorCode,
    message: string,
    opts: { action?: string; worldState?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "ActionError";
    this.code = code;
    this.action = opts.action;
    this.worldState = opts.worldState;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

/** Convenience error for protection refusals, carrying the offending position. */
export class ProtectionViolationError extends ActionError {
  readonly position: Position | undefined;

  constructor(
    code: "PROTECTED_REGION_VIOLATION" | "PROTECTED_BLOCK_VIOLATION",
    message: string,
    opts: { action?: string; position?: Position; worldState?: Record<string, unknown> } = {},
  ) {
    const worldState = {
      ...(opts.worldState ?? {}),
      ...(opts.position ? { position: opts.position } : {}),
    };
    super(code, message, { action: opts.action, worldState });
    this.name = "ProtectionViolationError";
    this.position = opts.position;
  }
}

/** Message-pattern → code inference, evaluated in order (first match wins). */
const INFERENCE: Array<{ re: RegExp; code: NormalizedErrorCode }> = [
  { re: /protected region/i, code: "PROTECTED_REGION_VIOLATION" },
  { re: /protected block/i, code: "PROTECTED_BLOCK_VIOLATION" },
  { re: /\b(timed?\s*out|timeout)\b/i, code: "TIMEOUT" },
  { re: /(no path|pathfind|cannot reach|unreachable|goalchanged)/i, code: "PATHFINDING_FAILED" },
  { re: /(unsafe|forbidden api|sandbox|disallowed (import|require))/i, code: "UNSAFE_CODE" },
  { re: /(typecheck|type error|\bTS\d{3,}\b)/i, code: "TYPECHECK_FAILED" },
  { re: /(no recipe|unknown recipe|recipe (not|missing|unknown))/i, code: "RECIPE_MISSING" },
  { re: /(cannot craft|craft(ing)? failed)/i, code: "CRAFTING_FAILED" },
  { re: /(inventory (is )?full|no (free )?slot)/i, code: "INVENTORY_FULL" },
  { re: /(no (suitable )?tool|need a .*(pickaxe|axe|shovel|hoe)|missing tool)/i, code: "TOOL_MISSING" },
  { re: /(missing item|not enough|insufficient|do(es)? not have|need .* but)/i, code: "ITEM_MISSING" },
  { re: /(block not found|no .* (nearby|in range)|cannot find block)/i, code: "BLOCK_NOT_FOUND" },
  { re: /(verification failed|verifier)/i, code: "VERIFICATION_FAILED" },
  { re: /fuzzy goal/i, code: "FUZZY_GOAL_FAILED" },
];

export interface NormalizeContext {
  /** The high-level action being attempted (overridden by ActionError). */
  action?: string;
  /** Fallback world state if the error doesn't carry its own. */
  worldState?: Record<string, unknown>;
}

/**
 * Normalize any thrown value into a {@link NormalizedError}. Typed
 * {@link ActionError}s keep their code; plain `Error`s are classified by
 * message; everything else becomes `UNKNOWN`/`RUNTIME_EXCEPTION`.
 */
export function normalizeError(
  error: unknown,
  context: NormalizeContext = {},
): NormalizedError {
  // 1) Typed errors carry their own code — preserve it.
  if (error instanceof ActionError) {
    return build(error.code, error.message, {
      ...(error.stack ? { stack: error.stack } : {}),
      action: error.action ?? context.action,
      worldState: error.worldState ?? context.worldState,
    });
  }

  // 2) Real Error: infer from message, default to a runtime exception.
  if (error instanceof Error) {
    const code =
      INFERENCE.find((m) => m.re.test(error.message))?.code ?? "RUNTIME_EXCEPTION";
    return build(code, error.message || error.name || "Error", {
      ...(error.stack ? { stack: error.stack } : {}),
      action: context.action,
      worldState: context.worldState,
    });
  }

  // 3) Non-Error throw (string, object, ...) — unclassifiable.
  const message = typeof error === "string" ? error : safeStringify(error);
  const inferred = INFERENCE.find((m) => m.re.test(message))?.code ?? "UNKNOWN";
  return build(inferred, message, {
    action: context.action,
    worldState: context.worldState,
  });
}

function build(
  code: NormalizedErrorCode,
  message: string,
  extra: {
    stack?: string;
    action?: string | undefined;
    worldState?: Record<string, unknown> | undefined;
  },
): NormalizedError {
  return {
    code,
    message,
    repairHint: REPAIR_HINTS[code],
    ...(extra.stack ? { stack: extra.stack } : {}),
    ...(extra.action ? { action: extra.action } : {}),
    ...(extra.worldState ? { worldState: extra.worldState } : {}),
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
