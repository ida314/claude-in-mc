/**
 * Strict JSON schema for plans, plus fail-closed parsing.
 *
 * The LLM is asked to emit exactly this snake_case shape:
 *
 *   {
 *     "goal": "...",
 *     "assumptions": [],
 *     "subgoals": [
 *       { "id", "description", "type", "success_criteria": {}, "preferred_skill": null }
 *     ],
 *     "verification_strategy": { "type", "criteria": {} }
 *   }
 *
 * {@link parsePlan} validates raw model output against {@link PlanJsonSchema} and
 * returns a normalized camelCase {@link Plan}, or `null` if anything is off — the
 * caller then fails closed. {@link PlanSchema} validates the internal camelCase
 * shape for persistence.
 */

import { z } from "zod";

import type { Plan } from "./types.js";

export const SUBGOAL_TYPES = [
  "gather",
  "craft",
  "smelt",
  "navigate",
  "build",
  "explore",
  "verify",
  "custom",
] as const;

export const VERIFICATION_TYPES = ["deterministic", "fuzzy", "hybrid"] as const;

const recordOfUnknown = z.record(z.string(), z.unknown());

/** The wire (LLM-facing) JSON contract, snake_case. */
export const PlanJsonSchema = z.object({
  goal: z.string().min(1),
  assumptions: z.array(z.string()).default([]),
  subgoals: z
    .array(
      z.object({
        id: z.string().min(1),
        description: z.string().min(1),
        type: z.enum(SUBGOAL_TYPES),
        success_criteria: recordOfUnknown.default({}),
        preferred_skill: z.string().min(1).nullable().default(null),
      }),
    )
    .min(1),
  verification_strategy: z.object({
    type: z.enum(VERIFICATION_TYPES),
    criteria: recordOfUnknown.default({}),
  }),
});

export type PlanJson = z.infer<typeof PlanJsonSchema>;

/** The internal (camelCase) plan shape, used for persistence/validation. */
export const PlanSchema = z.object({
  goal: z.string().min(1),
  assumptions: z.array(z.string()),
  subgoals: z
    .array(
      z.object({
        id: z.string().min(1),
        description: z.string().min(1),
        type: z.enum(SUBGOAL_TYPES),
        successCriteria: recordOfUnknown,
        preferredSkill: z.string().nullable(),
      }),
    )
    .min(1),
  verificationStrategy: z.object({
    type: z.enum(VERIFICATION_TYPES),
    criteria: recordOfUnknown,
  }),
});

/** Map a validated wire plan to the internal camelCase {@link Plan}. */
function toInternal(json: PlanJson): Plan {
  return {
    goal: json.goal,
    assumptions: json.assumptions,
    subgoals: json.subgoals.map((s) => ({
      id: s.id,
      description: s.description,
      type: s.type,
      successCriteria: s.success_criteria,
      preferredSkill: s.preferred_skill,
    })),
    verificationStrategy: {
      type: json.verification_strategy.type,
      criteria: json.verification_strategy.criteria,
    },
  };
}

/**
 * Pull the first balanced JSON object out of a model response, tolerating code
 * fences and surrounding prose. Returns the substring, or null if none is found.
 */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Validate and normalize raw model output (a JSON string or already-parsed
 * value) into a {@link Plan}. Returns null on any malformation — the caller
 * fails closed.
 */
export function parsePlan(raw: unknown): Plan | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const json = extractJsonObject(raw) ?? raw;
    try {
      candidate = JSON.parse(json);
    } catch {
      return null;
    }
  }
  const result = PlanJsonSchema.safeParse(candidate);
  if (!result.success) return null;
  return toInternal(result.data);
}
