/**
 * Runtime (zod) validators for persisted/agent-exchanged artifacts.
 *
 * These mirror the structural types in `src/types/index.ts` and are used to
 * validate anything crossing a trust boundary: data read back from disk,
 * LLM-produced plans, and skill metadata. Keep them in sync with the types.
 */

import { z } from "zod";

export const PositionSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

export const BoundsSchema = z.object({
  min: PositionSchema,
  max: PositionSchema,
});

export const DimensionSchema = z.enum(["overworld", "nether", "end"]);

export const InventorySummarySchema = z.object({
  items: z.record(z.string(), z.number().int().nonnegative()),
  usedSlots: z.number().int().nonnegative(),
  totalSlots: z.number().int().positive(),
});

export const ObservationSchema = z.object({
  timestamp: z.number().int(),
  dimension: DimensionSchema,
  position: PositionSchema,
  health: z.number(),
  food: z.number(),
  experience: z.number(),
  timeOfDay: z.number(),
  isRaining: z.boolean(),
  inventory: InventorySummarySchema,
  nearbyBlocks: z.record(z.string(), z.number()),
  nearbyEntities: z.record(z.string(), z.number()),
  notes: z.array(z.string()),
});

export const SkillGoalSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  kind: z.enum(["concrete", "fuzzy"]),
  target: z
    .object({
      item: z.string().optional(),
      quantity: z.number().int().positive().optional(),
      structure: z.string().optional(),
      location: PositionSchema.optional(),
    })
    .optional(),
  createdAt: z.number().int(),
});

export const SkillStatusSchema = z.enum([
  "proposed",
  "validated",
  "promoted",
  "quarantined",
  "deprecated",
]);

export const SkillMetadataSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  status: SkillStatusSchema,
  version: z.number().int().positive(),
  tags: z.array(z.string()),
  dependencies: z.array(z.string()),
  sourcePath: z.string(),
  verifierPath: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  stats: z.object({
    attempts: z.number().int().nonnegative(),
    successes: z.number().int().nonnegative(),
    lastRunAt: z.number().int().optional(),
  }),
});

export const ErrorCategorySchema = z.enum([
  "timeout",
  "pathfinding",
  "missing_resource",
  "missing_tool",
  "invalid_skill",
  "sandbox_violation",
  "safety_block",
  "environment",
  "llm",
  "unknown",
]);

export const NormalizedErrorSchema = z.object({
  category: ErrorCategorySchema,
  message: z.string(),
  retryable: z.boolean(),
  cause: z.string().optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});

export const VerificationResultSchema = z.object({
  passed: z.boolean(),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
  usedLlm: z.boolean(),
});

export const SkillResultSchema = z.object({
  skillId: z.string(),
  success: z.boolean(),
  durationMs: z.number().nonnegative(),
  observationAfter: ObservationSchema.optional(),
  verification: VerificationResultSchema.optional(),
  error: NormalizedErrorSchema.optional(),
  output: z.record(z.string(), z.unknown()).optional(),
});

export const SubgoalSchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  skillId: z.string().optional(),
  status: z.enum(["pending", "running", "succeeded", "failed", "skipped"]),
  successCriteria: z.string(),
  dependsOn: z.array(z.string()),
});

export const AgentPlanSchema = z.object({
  goalId: z.string().min(1),
  rationale: z.string(),
  subgoals: z.array(SubgoalSchema),
  createdAt: z.number().int(),
});

export const AgentRunSchema = z.object({
  id: z.string().min(1),
  goal: SkillGoalSchema,
  plan: AgentPlanSchema.optional(),
  status: z.enum(["pending", "running", "succeeded", "failed", "aborted"]),
  startedAt: z.number().int(),
  finishedAt: z.number().int().optional(),
  results: z.array(SkillResultSchema),
  liveExecution: z.boolean(),
  events: z.array(z.string()),
});
