/**
 * Planner vocabulary (Run 5).
 *
 * A {@link Planner} turns a user goal into a strict, validated {@link Plan}: an
 * ordered set of typed subgoals plus a verification strategy. The plan is the
 * contract between the (LLM or mock) planner and the deterministic run loop —
 * the loop never reads free-form model text, only a schema-validated Plan.
 *
 * The internal types are camelCase; the wire/JSON contract the LLM must emit is
 * snake_case (see {@link import("./schema.js")}). Parsing maps one to the other
 * and FAILS CLOSED (returns null / throws {@link PlannerError}) on malformed
 * output, so a hallucinating model can never inject an unvalidated plan.
 */

/** The kinds of subgoal the loop knows how to route to a skill + verifier. */
export type SubgoalType =
  | "gather"
  | "craft"
  | "smelt"
  | "navigate"
  | "build"
  | "explore"
  | "verify"
  | "custom";

/** One decomposed step of a plan. */
export interface PlanSubgoal {
  id: string;
  description: string;
  type: SubgoalType;
  /** Machine-usable success conditions / params (e.g. { item, count, bounds }). */
  successCriteria: Record<string, unknown>;
  /** Skill id the planner suggests, or null to let the selector decide. */
  preferredSkill: string | null;
}

/** How the overall goal should be verified. */
export interface VerificationStrategy {
  type: "deterministic" | "fuzzy" | "hybrid";
  criteria: Record<string, unknown>;
}

/** A validated plan produced by a {@link Planner}. */
export interface Plan {
  goal: string;
  assumptions: string[];
  subgoals: PlanSubgoal[];
  verificationStrategy: VerificationStrategy;
}

/** A lightweight skill descriptor the planner is shown when decomposing. */
export interface PlannerSkillInfo {
  id: string;
  name: string;
  description: string;
  type?: SubgoalType | string;
  tags?: string[];
}

/** Everything a planner needs to decompose a goal. */
export interface PlanRequest {
  /** Raw user goal text. */
  goalText: string;
  /** Deterministic classification ("concrete" | "fuzzy") from the goal parser. */
  goalKind: "concrete" | "fuzzy";
  /** Structured target parsed from the goal, when concrete. */
  target?: { item?: string; quantity?: number; structure?: string };
  /** Approved skills available for reuse (for `preferred_skill` hints). */
  availableSkills?: PlannerSkillInfo[];
  /** Free-form world/inventory context the planner may consider. */
  notes?: string[];
}

/** A goal decomposer. The LLM planner and the mock planner both implement this. */
export interface Planner {
  /** Short tag for logs/audit (e.g. "mock", "llm:local-model"). */
  readonly name: string;
  /** Produce a validated plan, or throw {@link PlannerError} on failure. */
  plan(request: PlanRequest): Promise<Plan>;
}

/** Raised when planning fails (transport error or malformed/invalid plan). */
export class PlannerError extends Error {
  readonly reason: "malformed_output" | "empty_plan" | "transport" | "unknown";
  constructor(reason: PlannerError["reason"], message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = "PlannerError";
    this.reason = reason;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}
