/**
 * Skill repair loop.
 *
 * When a skill fails — a thrown error, a verifier rejection, or a protection
 * refusal — the repairer asks the model to produce a PATCHED version of the
 * skill. It is given the original code plus all the evidence: the goal, the
 * observations, the normalized errors, the verifier's failure reasons, and any
 * protected-region/protected-block violations.
 *
 * Boundaries preserved:
 *   - The patch is still TypeScript against the Safe Skill API; it is statically
 *     re-validated and sandbox-tested by the generation pipeline before use.
 *   - {@link applyRepair} increments the skill version; the full prior version is
 *     preserved by {@link import("./storage.js").SkillStorage} (versions/v<N>.json),
 *     so diffs are always recoverable.
 *   - A skill that REPEATEDLY attempts protected actions is not repaired forever:
 *     the promotion gate quarantines it as `unsafe` (see the generation pipeline's
 *     repair loop), and a repaired skill must re-prove itself (drops to `testing`).
 *
 * The model only proposes text; deterministic code validates and gates it.
 */

import type { ChatMessage, LlmClient } from "../llm/index.js";
import { LlmError } from "../llm/index.js";
import { extractJsonObject } from "../planner/schema.js";
import type { ProtectionEvent } from "../safety/protectionService.js";
import type { NormalizedError } from "./errors.js";
import type { VerifierProposal } from "./generator.js";
import type { SkillArtifact } from "./types.js";

/** Everything the repairer is shown about a failure. */
export interface RepairRequest {
  /** The skill that failed (its current code is the starting point). */
  skill: SkillArtifact;
  /** What the skill was trying to accomplish. */
  goalText: string;
  /** Structured observations captured during the failing run. */
  observations: string[];
  /** Normalized errors thrown during the run. */
  errors: NormalizedError[];
  /** Reasons the verifier rejected the result. */
  verifierFailureReasons: string[];
  /** Protected-region / protected-block violations recorded during the run. */
  protectionViolations: ProtectionEvent[];
  /** Free-form extra notes. */
  notes?: string[];
}

/** The patched skill the repairer proposes. */
export interface RepairedSkillProposal {
  /** One-line summary of what changed and why. */
  summary: string;
  /** The full patched TypeScript source (still exporting runSkill). */
  code: string;
  /** Optionally an updated verifier proposal. */
  verifier?: VerifierProposal;
}

/** Raised when repair fails (transport or malformed patch). */
export class RepairError extends Error {
  readonly reason: "transport" | "malformed_output" | "missing_code" | "unknown";
  constructor(reason: RepairError["reason"], message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = "RepairError";
    this.reason = reason;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

/** A skill patcher. The LLM repairer implements this. */
export interface SkillRepairer {
  readonly name: string;
  repair(request: RepairRequest): Promise<RepairedSkillProposal>;
}

// --- prompt ----------------------------------------------------------------

export const REPAIR_SYSTEM_PROMPT = [
  "You repair Minecraft agent skills. You are given a skill that FAILED and all",
  "the evidence about why. Produce a corrected version of the SAME skill.",
  "",
  "Keep the Safe Skill API boundary exactly as before:",
  "  - Export `export async function runSkill(ctx, goal): Promise<SkillResult>`.",
  "  - Use ONLY ctx.* methods; no imports except `import type`; never use require,",
  "    eval, Function, process, fs, net, http, child_process, dynamic import,",
  "    globalThis, the raw bot object, or ProtectionService.",
  "  - If the failure was a protected-region/block refusal, do NOT try to force it;",
  "    choose targets outside protected areas or report inability to proceed.",
  "",
  "Respond with ONLY this JSON object (no prose, no code fences):",
  "{",
  '  "summary": string,',
  '  "code": string,',
  '  "verifier"?: { "type": "deterministic"|"fuzzy"|"hybrid", "description": string, "criteria": object }',
  "}",
].join("\n");

export function buildRepairPrompt(request: RepairRequest): ChatMessage[] {
  const lines: string[] = [
    `Goal: ${request.goalText}`,
    `Skill: ${request.skill.name} (id ${request.skill.id}, v${request.skill.version})`,
    "",
    "Current implementation:",
    request.skill.implementation,
    "",
  ];

  if (request.errors.length) {
    lines.push("Normalized errors:");
    for (const e of request.errors) {
      lines.push(`  - [${e.code}] ${e.message} — hint: ${e.repairHint}`);
    }
  }
  if (request.verifierFailureReasons.length) {
    lines.push("Verifier failure reasons:");
    for (const r of request.verifierFailureReasons) lines.push(`  - ${r}`);
  }
  if (request.protectionViolations.length) {
    lines.push("Protected-region / protected-block violations (DO NOT force these):");
    for (const v of request.protectionViolations) {
      lines.push(
        `  - ${v.decision} ${v.action} at ${v.position.x},${v.position.y},${v.position.z}` +
          (v.matchedRegion ? ` (region ${v.matchedRegion})` : "") +
          (v.matchedRule ? ` (rule ${v.matchedRule})` : ""),
      );
    }
  }
  if (request.observations.length) {
    lines.push("Observations:");
    for (const o of request.observations.slice(-12)) lines.push(`  - ${o}`);
  }
  if (request.notes?.length) {
    lines.push("Notes:");
    for (const n of request.notes) lines.push(`  - ${n}`);
  }
  lines.push("", "Return the patched skill JSON now.");

  return [
    { role: "system", content: REPAIR_SYSTEM_PROMPT },
    { role: "user", content: lines.join("\n") },
  ];
}

// --- parsing ---------------------------------------------------------------

/**
 * Parse a repairer response into a {@link RepairedSkillProposal}, or null if the
 * output is malformed / lacks code. Fail-closed: a missing/empty patch is null.
 */
export function parseRepairedSkill(raw: unknown): RepairedSkillProposal | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const json = extractJsonObject(raw) ?? raw;
    try {
      candidate = JSON.parse(json);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object") return null;
  const o = candidate as Record<string, unknown>;
  if (typeof o.code !== "string" || o.code.trim().length === 0) return null;
  const summary = typeof o.summary === "string" ? o.summary : "patched skill";
  const proposal: RepairedSkillProposal = { summary, code: o.code };
  if (o.verifier && typeof o.verifier === "object") {
    const v = o.verifier as Record<string, unknown>;
    if (
      (v.type === "deterministic" || v.type === "fuzzy" || v.type === "hybrid") &&
      v.criteria &&
      typeof v.criteria === "object"
    ) {
      proposal.verifier = {
        type: v.type,
        description: typeof v.description === "string" ? v.description : "",
        criteria: v.criteria as Record<string, unknown>,
      };
    }
  }
  return proposal;
}

// --- applying --------------------------------------------------------------

/** Render a verifier proposal into the artifact's human-readable verifier field. */
export function describeVerifier(v: VerifierProposal): string {
  const detail = v.description.trim() || JSON.stringify(v.criteria);
  return `${v.type}: ${detail}`;
}

/**
 * Apply a repair to a skill: swap in the patched code, optionally update the
 * verifier, and INCREMENT the version. A repaired skill must re-earn approval,
 * so an `approved` skill drops back to `testing`. Pure — persistence (which also
 * snapshots the prior version) is the caller's job.
 */
export function applyRepair(
  skill: SkillArtifact,
  repaired: RepairedSkillProposal,
  now: number = Date.now(),
): SkillArtifact {
  return {
    ...skill,
    implementation: repaired.code,
    ...(repaired.verifier ? { successVerifier: describeVerifier(repaired.verifier) } : {}),
    version: skill.version + 1,
    updatedAt: now,
    status: skill.status === "approved" ? "testing" : skill.status,
  };
}

// --- the repairer ----------------------------------------------------------

export interface SkillRepairerOptions {
  client: LlmClient;
  temperature?: number;
  maxTokens?: number;
}

/** Build an LLM-backed {@link SkillRepairer} over any {@link LlmClient}. */
export function makeSkillRepairer(opts: SkillRepairerOptions): SkillRepairer {
  const { client } = opts;
  return {
    name: `repair:${client.model}`,
    async repair(request: RepairRequest): Promise<RepairedSkillProposal> {
      const messages = buildRepairPrompt(request);
      let content: string;
      try {
        const res = await client.chat({
          messages,
          temperature: opts.temperature ?? 0.2,
          jsonMode: true,
          ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
        });
        content = res.content;
      } catch (err) {
        if (err instanceof LlmError) {
          throw new RepairError("transport", `repair LLM call failed: ${err.message}`, { cause: err });
        }
        throw new RepairError("unknown", `repair failed: ${(err as Error).message}`, { cause: err });
      }

      const proposal = parseRepairedSkill(content);
      if (!proposal) {
        throw new RepairError(
          "malformed_output",
          `repairer (${client.model}) returned malformed/empty patch — failing closed`,
        );
      }
      return proposal;
    },
  };
}
