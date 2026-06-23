/**
 * Static "is this skill source allowed to run" screen.
 *
 * Generated skills may ONLY talk to the world through the typed
 * {@link import("./context.js").SkillContext}. They must not reach raw
 * Mineflayer internals, raw Node APIs, the filesystem, the process, the
 * network, `eval`, `child_process`, or dynamic imports. The typed boundary
 * already removes those from the skill's parameters; this scan is the
 * belt-and-suspenders static check that rejects source which tries to smuggle
 * them in by other means (globals, string eval, dynamic import).
 *
 * This is a cheap lexical screen, not a security sandbox. True isolation (a
 * locked-down VM / worker with no ambient capabilities) is a later phase; this
 * provides the UNSAFE_CODE gate and a fast, testable first line of defense.
 */

/** A single forbidden pattern and why it is rejected. */
export interface UnsafePattern {
  re: RegExp;
  reason: string;
}

/** Forbidden constructs. Matched against skill source text. */
export const UNSAFE_PATTERNS: readonly UnsafePattern[] = [
  { re: /\beval\s*\(/, reason: "eval() is forbidden" },
  { re: /\bnew\s+Function\s*\(/, reason: "the Function constructor is forbidden" },
  { re: /\brequire\s*\(/, reason: "require() is forbidden" },
  { re: /\bimport\s*\(/, reason: "dynamic import() is forbidden" },
  { re: /\bprocess\b/, reason: "access to `process` is forbidden" },
  { re: /\bchild_process\b/, reason: "child_process is forbidden" },
  { re: /\bglobalThis\b/, reason: "access to `globalThis` is forbidden" },
  { re: /\b__dirname\b|\b__filename\b/, reason: "module path globals are forbidden" },
  { re: /\bnode:[a-z_]+/, reason: "importing node: builtins is forbidden" },
  { re: /\bfrom\s+['"](fs|net|http|https|dns|os|vm|worker_threads|cluster|dgram|tls)['"]/,
    reason: "importing Node builtins is forbidden" },
  { re: /\b(fs|fsPromises)\s*\.\s*(read|write|append|unlink|rm|mkdir|open)/,
    reason: "filesystem access is forbidden" },
  { re: /\b(fetch|XMLHttpRequest|WebSocket)\s*\(/, reason: "network access is forbidden" },
  { re: /\bReflect\s*\.\s*(get|set|apply|construct)/, reason: "Reflect metaprogramming is forbidden" },
  { re: /\bconstructor\s*\.\s*constructor\b/, reason: "constructor.constructor escape is forbidden" },
  // Raw Mineflayer / world internals: a generated skill may only touch the
  // typed SkillContext, never the bot object or prismarine/vec3 internals.
  { re: /\bmineflayer\b/i, reason: "raw Mineflayer access is forbidden — use the SkillContext" },
  { re: /\bprismarine\b/i, reason: "prismarine internals are forbidden" },
  { re: /\bvec3\b/i, reason: "raw vec3 access is forbidden" },
  { re: /\bbot\b/, reason: "direct bot access is forbidden — use the SkillContext API" },
  // Attempts to reach or disable the ProtectionService are rejected outright.
  { re: /\bProtectionService\b/, reason: "referencing ProtectionService is forbidden" },
  {
    re: /\b(disableProtection|protectionDisabled|overrideRunRequested|overrideConfigAllowed|allowDestructiveProtectedActions)\b/,
    reason: "attempting to bypass protection is forbidden",
  },
];

export interface UnsafeScanResult {
  safe: boolean;
  /** Distinct reasons the source was rejected (empty when safe). */
  violations: string[];
}

/**
 * Lexically scan skill source for forbidden constructs. Returns every distinct
 * violation so the repair prompt can list them. Comments/strings are not
 * stripped: a skill that even *mentions* `child_process` in a string is
 * rejected, which is the conservative, fail-closed choice for this gate.
 */
export function scanForUnsafeCode(source: string): UnsafeScanResult {
  const violations: string[] = [];
  for (const { re, reason } of UNSAFE_PATTERNS) {
    if (re.test(source) && !violations.includes(reason)) {
      violations.push(reason);
    }
  }
  return { safe: violations.length === 0, violations };
}
