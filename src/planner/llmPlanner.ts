/**
 * LLM-backed planner.
 *
 * Builds a strict-output prompt, asks an {@link LlmClient} to decompose the goal,
 * then validates the reply with {@link parsePlan}. If the model returns malformed
 * or non-conforming JSON — or no usable plan — the planner FAILS CLOSED by
 * throwing {@link PlannerError}; the run loop turns that into an aborted run with
 * a normalized error rather than acting on an unvalidated plan.
 *
 * Works with any OpenAI-compatible endpoint (local or cloud); tests drive it with
 * a {@link import("../llm/mock.js").MockLlmClient}, so no credentials are needed.
 */

import type { ChatMessage, LlmClient } from "../llm/index.js";
import { LlmError } from "../llm/index.js";
import { parsePlan } from "./schema.js";
import { PlannerError, type Plan, type PlanRequest, type Planner } from "./types.js";

const SYSTEM_PROMPT = [
  "You are the planning module of a Minecraft agent. You DO NOT control the bot;",
  "deterministic code executes skills and verifies results. Your only job is to",
  "decompose the user goal into an ordered list of concrete subgoals.",
  "",
  "Respond with ONLY a single JSON object, no prose, no code fences, matching:",
  "{",
  '  "goal": string,',
  '  "assumptions": string[],',
  '  "subgoals": [',
  '    { "id": string, "description": string,',
  '      "type": "gather"|"craft"|"smelt"|"navigate"|"build"|"explore"|"verify"|"custom",',
  '      "success_criteria": object, "preferred_skill": string|null }',
  "  ],",
  '  "verification_strategy": { "type": "deterministic"|"fuzzy"|"hybrid", "criteria": object }',
  "}",
  "",
  "Put machine-usable fields in success_criteria (e.g. item, count, bounds, location).",
  "End most plans with a verify subgoal. Prefer reusing an available skill by id.",
].join("\n");

export interface LlmPlannerOptions {
  client: LlmClient;
  /** Sampling temperature; default 0.2 for stable structure. */
  temperature?: number;
  maxTokens?: number;
}

/** Render the user prompt for a plan request. */
export function buildPlannerUserPrompt(request: PlanRequest): string {
  const lines: string[] = [`User goal: ${request.goalText}`, `Goal kind: ${request.goalKind}`];
  if (request.target) {
    lines.push(`Parsed target: ${JSON.stringify(request.target)}`);
  }
  if (request.availableSkills?.length) {
    lines.push("Available approved skills (reuse by id when suitable):");
    for (const s of request.availableSkills) {
      lines.push(`  - ${s.id}: ${s.description}`);
    }
  } else {
    lines.push("No reusable skills are available; describe subgoals generically.");
  }
  if (request.notes?.length) {
    lines.push("Context:");
    for (const n of request.notes) lines.push(`  - ${n}`);
  }
  lines.push("Return the plan JSON now.");
  return lines.join("\n");
}

export function makeLlmPlanner(opts: LlmPlannerOptions): Planner {
  const { client } = opts;
  return {
    name: `llm:${client.model}`,
    async plan(request: PlanRequest): Promise<Plan> {
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildPlannerUserPrompt(request) },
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
          throw new PlannerError("transport", `planner LLM call failed: ${err.message}`, { cause: err });
        }
        throw new PlannerError("unknown", `planner failed: ${(err as Error).message}`, { cause: err });
      }

      const plan = parsePlan(content);
      if (!plan) {
        throw new PlannerError(
          "malformed_output",
          `planner (${client.model}) returned malformed/invalid plan JSON — failing closed`,
        );
      }
      if (plan.subgoals.length === 0) {
        throw new PlannerError("empty_plan", "planner returned a plan with no subgoals");
      }
      return plan;
    },
  };
}
