/**
 * Runtime (zod) validators for skill artifacts.
 *
 * Skills are read back from disk (a trust boundary) and, in later phases, are
 * authored by an LLM (another trust boundary). Both must be validated before
 * use. These mirror the structural types in `src/skills/types.ts`.
 */

import { z } from "zod";

import { NORMALIZED_ERROR_CODES } from "./errors.js";

export const SkillLifecycleStatusSchema = z.enum([
  "draft",
  "testing",
  "approved",
  "deprecated",
  "unsafe",
]);

export const SkillGoalSchemaSchema = z.object({
  description: z.string(),
  parameters: z.record(z.string(), z.string()).optional(),
});

export const SkillExampleSchema = z.object({
  goal: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
  notes: z.string().optional(),
});

export const SkillFailureSchema = z.object({
  timestamp: z.number().int(),
  code: z.enum(NORMALIZED_ERROR_CODES),
  message: z.string(),
  version: z.number().int().positive(),
});

export const SkillEmbeddingSchema = z.object({
  text: z.string().nullable(),
  model: z.string().nullable(),
  vector: z.array(z.number()).nullable(),
});

/** Metadata as persisted to `metadata.json` (no implementation source). */
export const SkillArtifactMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  goalSchema: SkillGoalSchemaSchema,
  preconditions: z.array(z.string()),
  requiredItems: z.array(z.string()),
  requiredTools: z.array(z.string()),
  examples: z.array(SkillExampleSchema),
  successVerifier: z.string(),
  failureHistory: z.array(SkillFailureSchema),
  embedding: SkillEmbeddingSchema,
  tags: z.array(z.string()),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  version: z.number().int().positive(),
  status: SkillLifecycleStatusSchema,
});

/** Full artifact (metadata + implementation source). */
export const SkillArtifactSchema = SkillArtifactMetaSchema.extend({
  implementation: z.string(),
});
