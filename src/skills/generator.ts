/**
 * LLM-backed skill generator.
 *
 * Given a subgoal the existing library cannot satisfy, the generator asks the
 * model to author a NEW skill — but only TypeScript against the Safe Skill API,
 * wrapped in the mandatory `runSkill(ctx, goal)` entrypoint. Alongside the code
 * the model must produce skill metadata, preconditions, a verifier proposal, and
 * a test-scenario proposal.
 *
 * Critical rule (verifiers first, code second): a skill without a clear,
 * machine-checkable success condition must NOT be generated. {@link parseGeneratedSkill}
 * rejects any proposal whose verifier has no usable criteria, so we never accept
 * code we cannot verify.
 *
 * The model NEVER controls the bot. It emits a JSON proposal that deterministic
 * code validates ({@link import("./staticValidation.js").validateGeneratedSkill}),
 * sandbox-tests, and only then promotes. Tests drive this with a
 * {@link import("../llm/mock.js").MockLlmClient}; no credentials are required.
 */

import { z } from "zod";

import type { ChatMessage, LlmClient } from "../llm/index.js";
import { LlmError } from "../llm/index.js";
import { extractJsonObject } from "../planner/schema.js";
import type { Position } from "../types/index.js";
import type { SkillGoalSchema } from "./types.js";

// --- proposal shapes -------------------------------------------------------

/** The verifier the model proposes for the new skill (criteria drive the check). */
export interface VerifierProposal {
  type: "deterministic" | "fuzzy" | "hybrid";
  /** One-line description of the success condition. */
  description: string;
  /** Machine-usable criteria (e.g. { item, count } or { bounds } or { location }). */
  criteria: Record<string, unknown>;
}

/** A self-contained, server-free dry-run the skill must pass before promotion. */
export interface TestScenarioProposal {
  description: string;
  /** Params passed to runSkill's goal. */
  params: Record<string, unknown>;
  /** Seed world blocks: "x,y,z" → block id. */
  world?: Record<string, string>;
  /** Seed inventory: item id → count. */
  inventory?: Record<string, number>;
  /** Starting bot position. */
  position?: Position;
  /** Search radius for gather/find. */
  searchRadius?: number;
  /** Expected high-level outcome (informational; the verifier is authoritative). */
  expected?: Record<string, unknown>;
}

/** A complete, validated proposal for a new skill. */
export interface GeneratedSkillProposal {
  name: string;
  description: string;
  goalSchema: SkillGoalSchema;
  preconditions: string[];
  requiredItems: string[];
  requiredTools: string[];
  tags: string[];
  verifier: VerifierProposal;
  testScenario: TestScenarioProposal;
  /** TypeScript source exporting `async function runSkill(ctx, goal)`. */
  code: string;
}

/** What a generator/repairer needs to know about the subgoal to author a skill. */
export interface SkillGenerationRequest {
  /** Subgoal id, for traceability. */
  subgoalId?: string;
  /** The subgoal text (what the skill must accomplish). */
  goalText: string;
  /** The subgoal type, used to hint the verifier kind. */
  type: string;
  /** Machine-usable success criteria from the plan. */
  successCriteria: Record<string, unknown>;
  /** Free-form world/inventory context. */
  notes?: string[];
}

/** Raised when generation fails (transport or an unusable proposal). */
export class GeneratorError extends Error {
  readonly reason:
    | "transport"
    | "malformed_output"
    | "missing_verifier"
    | "missing_code"
    | "unknown";
  constructor(reason: GeneratorError["reason"], message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = "GeneratorError";
    this.reason = reason;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

/** A skill author. The LLM generator implements this. */
export interface SkillGenerator {
  readonly name: string;
  generate(request: SkillGenerationRequest): Promise<GeneratedSkillProposal>;
}

// --- wire schema + parsing -------------------------------------------------

const PositionJson = z.object({ x: z.number(), y: z.number(), z: z.number() });

/** The snake_case JSON contract the model must emit. */
export const GeneratedSkillJsonSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  goal_schema: z
    .object({
      description: z.string().default(""),
      parameters: z.record(z.string(), z.string()).optional(),
    })
    .default({ description: "" }),
  preconditions: z.array(z.string()).default([]),
  required_items: z.array(z.string()).default([]),
  required_tools: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  verifier: z.object({
    type: z.enum(["deterministic", "fuzzy", "hybrid"]),
    description: z.string().default(""),
    criteria: z.record(z.string(), z.unknown()).default({}),
  }),
  test_scenario: z
    .object({
      description: z.string().default(""),
      params: z.record(z.string(), z.unknown()).default({}),
      world: z.record(z.string(), z.string()).optional(),
      inventory: z.record(z.string(), z.number()).optional(),
      position: PositionJson.optional(),
      search_radius: z.number().optional(),
      expected: z.record(z.string(), z.unknown()).optional(),
    })
    .default({ description: "", params: {} }),
  code: z.string().min(1),
});

export type GeneratedSkillJson = z.infer<typeof GeneratedSkillJsonSchema>;

/** Discriminated parse result, so callers can branch on the rejection reason. */
export type ParseSkillResult =
  | { ok: true; proposal: GeneratedSkillProposal }
  | { ok: false; reason: "malformed_output" | "missing_verifier" | "missing_code"; message: string };

/** True if a verifier proposal expresses a clear, machine-usable success condition. */
function hasClearSuccessCondition(v: GeneratedSkillJson["verifier"]): boolean {
  return Object.keys(v.criteria).length > 0 || v.description.trim().length >= 8;
}

function toProposal(json: GeneratedSkillJson): GeneratedSkillProposal {
  const ts = json.test_scenario;
  const scenario: TestScenarioProposal = {
    description: ts.description,
    params: ts.params,
    ...(ts.world ? { world: ts.world } : {}),
    ...(ts.inventory ? { inventory: ts.inventory } : {}),
    ...(ts.position ? { position: ts.position } : {}),
    ...(ts.search_radius !== undefined ? { searchRadius: ts.search_radius } : {}),
    ...(ts.expected ? { expected: ts.expected } : {}),
  };
  return {
    name: json.name,
    description: json.description,
    goalSchema: {
      description: json.goal_schema.description,
      ...(json.goal_schema.parameters ? { parameters: json.goal_schema.parameters } : {}),
    },
    preconditions: json.preconditions,
    requiredItems: json.required_items,
    requiredTools: json.required_tools,
    tags: json.tags,
    verifier: {
      type: json.verifier.type,
      description: json.verifier.description,
      criteria: json.verifier.criteria,
    },
    testScenario: scenario,
    code: json.code,
  };
}

/**
 * Validate and normalize raw model output into a {@link GeneratedSkillProposal}.
 * Enforces the verifier-first rule: a proposal without a clear success condition
 * is rejected rather than accepted as un-verifiable code.
 */
export function parseGeneratedSkill(raw: unknown): ParseSkillResult {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const json = extractJsonObject(raw) ?? raw;
    try {
      candidate = JSON.parse(json);
    } catch {
      return { ok: false, reason: "malformed_output", message: "response was not valid JSON" };
    }
  }
  const result = GeneratedSkillJsonSchema.safeParse(candidate);
  if (!result.success) {
    return {
      ok: false,
      reason: "malformed_output",
      message: `proposal failed schema validation: ${result.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    };
  }
  // Verifiers first: refuse to generate a skill we cannot verify.
  if (!hasClearSuccessCondition(result.data.verifier)) {
    return {
      ok: false,
      reason: "missing_verifier",
      message:
        "verifier proposal has no clear success condition (empty criteria and no description) — not generating",
    };
  }
  return { ok: true, proposal: toProposal(result.data) };
}

// --- prompt ----------------------------------------------------------------

export const GENERATOR_SYSTEM_PROMPT = [
  "You author Minecraft agent skills. You DO NOT control the bot. You write a",
  "single new skill as TypeScript that uses ONLY the Safe Skill API, then return",
  "everything as one JSON object.",
  "",
  "The Safe Skill API (the `ctx` parameter) is the ONLY way to touch the world:",
  "  perception: getInventory(), getPosition(), getHealth(), getHunger(),",
  "    getDimension(), findNearbyBlocks(name, radius, limit), scanArea(bounds)",
  "  movement:   navigateTo(position)",
  "  mutation:   gatherBlock(name, count), clearArea(bounds), craftItem(name, count),",
  "    smeltItem(name, count), equipBestTool(name), placeBlock(name, position),",
  "    buildBlueprint({ name?, blocks: [{ position, blockName }] })",
  "  io:         waitFor(cond, ms), say(msg), logObservation(msg)",
  "",
  "HARD RULES for the code:",
  "  - Export exactly: export async function runSkill(ctx, goal): Promise<SkillResult>",
  "  - SkillResult = { success: boolean, summary: string, observations?: string[], data?: object }",
  "  - Read params from `goal.params`. Return success=true only when the goal is met.",
  "  - NO imports except `import type` of SkillContext/SkillGoal/SkillResult.",
  "  - NEVER use require, eval, Function, process, fs, net, http, child_process,",
  "    dynamic import, globalThis, the raw bot object, or ProtectionService.",
  "  - Mutating the world is always protection-checked; handle skips/refusals.",
  "",
  "CRITICAL: propose the VERIFIER FIRST. If you cannot state a clear, checkable",
  "success condition, do not write the skill. Put machine-usable fields in",
  "verifier.criteria (e.g. item+count, bounds, or location).",
  "",
  "Respond with ONLY this JSON object (no prose, no code fences):",
  "{",
  '  "name": string, "description": string,',
  '  "goal_schema": { "description": string, "parameters"?: { [k]: string } },',
  '  "preconditions": string[], "required_items": string[], "required_tools": string[],',
  '  "tags": string[],',
  '  "verifier": { "type": "deterministic"|"fuzzy"|"hybrid", "description": string, "criteria": object },',
  '  "test_scenario": { "description": string, "params": object, "world"?: { "x,y,z": string },',
  '    "inventory"?: { [item]: number }, "position"?: {x,y,z}, "search_radius"?: number, "expected"?: object },',
  '  "code": string',
  "}",
].join("\n");

export function buildGeneratorUserPrompt(request: SkillGenerationRequest): string {
  const lines: string[] = [
    `Author a skill for this subgoal: ${request.goalText}`,
    `Subgoal type: ${request.type}`,
    `Success criteria: ${JSON.stringify(request.successCriteria)}`,
  ];
  if (request.notes?.length) {
    lines.push("Context:");
    for (const n of request.notes) lines.push(`  - ${n}`);
  }
  lines.push("Return the skill proposal JSON now.");
  return lines.join("\n");
}

export interface SkillGeneratorOptions {
  client: LlmClient;
  /** Sampling temperature; default 0.2 for stable structure. */
  temperature?: number;
  maxTokens?: number;
}

/** Build an LLM-backed {@link SkillGenerator} over any {@link LlmClient}. */
export function makeSkillGenerator(opts: SkillGeneratorOptions): SkillGenerator {
  const { client } = opts;
  return {
    name: `gen:${client.model}`,
    async generate(request: SkillGenerationRequest): Promise<GeneratedSkillProposal> {
      const messages: ChatMessage[] = [
        { role: "system", content: GENERATOR_SYSTEM_PROMPT },
        { role: "user", content: buildGeneratorUserPrompt(request) },
      ];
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
          throw new GeneratorError("transport", `generator LLM call failed: ${err.message}`, { cause: err });
        }
        throw new GeneratorError("unknown", `generator failed: ${(err as Error).message}`, { cause: err });
      }

      const parsed = parseGeneratedSkill(content);
      if (!parsed.ok) {
        throw new GeneratorError(parsed.reason, `generator (${client.model}): ${parsed.message}`);
      }
      return parsed.proposal;
    },
  };
}
