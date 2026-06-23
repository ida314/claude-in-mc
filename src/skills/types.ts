/**
 * The rich, versioned skill artifact (Run 3).
 *
 * A skill in the library is more than a blob of code: it carries the contract
 * it satisfies (goal schema, preconditions, required items/tools), its proposed
 * success verifier, worked examples, a failure history the repair loop appends
 * to, and search metadata for later semantic retrieval. The TypeScript
 * implementation is stored alongside (in `implementation.ts`) but is also part
 * of the in-memory artifact so a skill is a single self-contained object.
 *
 * Runtime validators live in `src/skills/schema.ts`; keep the two in sync.
 */

import type { NormalizedErrorCode } from "./errors.js";

/**
 * Lifecycle state of a skill. The happy path is draft → testing → approved.
 * `deprecated` retires a superseded skill; `unsafe` quarantines a skill that
 * repeatedly attempted protected actions — neither is auto-runnable.
 */
export type SkillLifecycleStatus =
  | "draft"
  | "testing"
  | "approved"
  | "deprecated"
  | "unsafe";

/**
 * A lightweight description of the goal a skill satisfies. A real JSON Schema
 * can be slotted in later; for now it is a typed, structured placeholder.
 */
export interface SkillGoalSchema {
  /** What the skill accomplishes, in one line. */
  description: string;
  /** Named parameters the skill accepts, e.g. { item: "string", count: "number" }. */
  parameters?: Record<string, string>;
}

/** A worked example invocation, used as a few-shot and a smoke check. */
export interface SkillExample {
  /** The goal/prompt this example satisfies. */
  goal: string;
  /** Concrete params for the example invocation. */
  params?: Record<string, unknown>;
  /** Optional commentary. */
  notes?: string;
}

/** One recorded failure of the skill, appended by the repair loop. */
export interface SkillFailure {
  /** Unix epoch milliseconds. */
  timestamp: number;
  /** Normalized failure code. */
  code: NormalizedErrorCode;
  message: string;
  /** Skill version that failed. */
  version: number;
}

/**
 * Placeholder for semantic-search metadata. The embedding vector is computed by
 * a later phase; `text` is the string that will be embedded.
 */
export interface SkillEmbedding {
  /** Text that represents the skill for retrieval (name + description + tags). */
  text: string | null;
  /** Embedding model id used, once computed. */
  model: string | null;
  /** The embedding vector, once computed. */
  vector: number[] | null;
}

/** A complete, versioned skill artifact. */
export interface SkillArtifact {
  id: string;
  name: string;
  description: string;
  /** The contract the skill satisfies. */
  goalSchema: SkillGoalSchema;
  /** Human-readable conditions that must hold before running. */
  preconditions: string[];
  /** Item ids the skill consumes/needs. */
  requiredItems: string[];
  /** Tool ids the skill needs equipped. */
  requiredTools: string[];
  /** TypeScript source of the skill (also persisted to implementation.ts). */
  implementation: string;
  examples: SkillExample[];
  /** Proposed success verifier (code or human-readable criterion). */
  successVerifier: string;
  /** Append-only failure history. */
  failureHistory: SkillFailure[];
  /** Search/embedding metadata placeholder. */
  embedding: SkillEmbedding;
  tags: string[];
  /** Unix epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
  /** Monotonic version, bumped on each saved revision. */
  version: number;
  status: SkillLifecycleStatus;
}

/** Metadata view of a skill: everything except the implementation source. */
export type SkillArtifactMeta = Omit<SkillArtifact, "implementation">;

/** Fields a caller provides to create a new skill; the rest are defaulted. */
export interface NewSkillInput {
  name: string;
  description: string;
  implementation: string;
  goalSchema: SkillGoalSchema;
  successVerifier: string;
  preconditions?: string[];
  requiredItems?: string[];
  requiredTools?: string[];
  examples?: SkillExample[];
  tags?: string[];
  status?: SkillLifecycleStatus;
  /** Optional explicit id; otherwise derived from the name. */
  id?: string;
}
