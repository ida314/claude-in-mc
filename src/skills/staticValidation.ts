/**
 * Static validation for generated skill source.
 *
 * Before a generated skill is EVER executed, its TypeScript source must pass a
 * static screen. This builds on the lexical {@link scanForUnsafeCode} pass (which
 * rejects eval/Function/require/process/fs/net/dynamic-import/globals/raw bot/
 * ProtectionService access) and adds two structural rules a single regex sweep
 * cannot express cleanly:
 *
 *   1. Imports are allow-listed: a generated skill receives the SkillContext as a
 *      parameter, so it has NO reason to import values. Only type-only imports
 *      (`import type … from …`) survive transpilation and are permitted; every
 *      value import and re-export is rejected.
 *   2. The module must export the required entrypoint
 *      `export async function runSkill(ctx, goal)` — without it there is nothing
 *      safe to run.
 *
 * Fail-closed: if validation fails, the caller must NOT execute the code (see
 * {@link import("./sandboxRunner.js").SandboxSkillRunner}) and should log the
 * rejected attempt.
 */

import { scanForUnsafeCode } from "./sandbox.js";

export interface StaticValidationResult {
  valid: boolean;
  /** Every distinct reason the source was rejected (empty when valid). */
  violations: string[];
}

/** Matches the required `export async function runSkill(` entrypoint. */
const RUN_SKILL_RE = /export\s+async\s+function\s+runSkill\s*\(/;

/**
 * Inspect import/export statements and reject anything that is not a type-only
 * import. Generated skills must not pull in runtime modules.
 */
export function checkImports(source: string): string[] {
  const violations: string[] = [];

  // Every `import …` statement (single-line; generated code is single-statement
  // per line, and multi-line imports still begin with `import`).
  const importLines = source.match(/^[ \t]*import\b[^\n]*$/gm) ?? [];
  for (const line of importLines) {
    const trimmed = line.trim();
    if (/^import\s+type\b/.test(trimmed)) continue; // type-only import is erased
    violations.push(`value import is forbidden (use the SkillContext): ${trimmed}`);
  }

  // `export … from …` re-exports pull in modules too.
  const reExports = source.match(/^[ \t]*export\b[^\n]*\bfrom\b[^\n]*$/gm) ?? [];
  for (const line of reExports) {
    const trimmed = line.trim();
    if (/^export\s+type\b/.test(trimmed)) continue;
    violations.push(`re-export is forbidden: ${trimmed}`);
  }

  return violations;
}

/**
 * Fully validate generated skill source: the lexical unsafe-code screen, import
 * allow-listing, and the structural `runSkill` entrypoint check. Returns all
 * distinct violations so the repair prompt can list them.
 */
export function validateGeneratedSkill(source: string): StaticValidationResult {
  const violations: string[] = [];

  const lexical = scanForUnsafeCode(source);
  for (const v of lexical.violations) if (!violations.includes(v)) violations.push(v);

  for (const v of checkImports(source)) if (!violations.includes(v)) violations.push(v);

  if (!RUN_SKILL_RE.test(source)) {
    violations.push(
      "must export `async function runSkill(ctx, goal): Promise<SkillResult>`",
    );
  }

  return { valid: violations.length === 0, violations };
}
