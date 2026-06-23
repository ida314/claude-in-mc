/**
 * Public surface of the planner subsystem: the Planner interface + types, the
 * strict JSON schema and fail-closed parser, the LLM-backed planner, and the
 * deterministic mock planner used for offline runs and tests.
 */

export type {
  Plan,
  PlanSubgoal,
  VerificationStrategy,
  SubgoalType,
  PlanRequest,
  Planner,
  PlannerSkillInfo,
} from "./types.js";
export { PlannerError } from "./types.js";

export {
  PlanJsonSchema,
  PlanSchema,
  parsePlan,
  extractJsonObject,
  SUBGOAL_TYPES,
  VERIFICATION_TYPES,
  type PlanJson,
} from "./schema.js";

export { makeLlmPlanner, buildPlannerUserPrompt, type LlmPlannerOptions } from "./llmPlanner.js";
export { makeMockPlanner, planFor } from "./mockPlanner.js";
