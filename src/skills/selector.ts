/**
 * Skill selection / retrieval.
 *
 * Given a subgoal (its description, type, and an optional preferred skill id),
 * rank the library's *approved* skills by how well they fit. Selection is
 * deterministic and dependency-free:
 *
 *   1. exact id/name match               (strongest signal)
 *   2. an explicit preferred_skill hint   (planner's suggestion)
 *   3. keyword overlap over the skill's name, description, tags, goal-schema
 *      description + parameter names, and worked-example goals
 *   4. optional embedding similarity      (only if a provider + vectors exist)
 *
 * Only `approved` skills are eligible by default — a draft/unsafe/deprecated
 * skill is never auto-selected for execution. Embeddings are optional and
 * pluggable; the selector is fully functional without them.
 */

import type { EmbeddingProvider } from "./embeddings.js";
import { cosineSimilarity } from "./embeddings.js";
import type { SkillArtifact, SkillArtifactMeta } from "./types.js";

/** A ranked selection candidate. */
export interface SkillCandidate<T extends SkillArtifactMeta = SkillArtifact> {
  skill: T;
  /** Aggregate relevance score (higher is better). */
  score: number;
  /** Which signals contributed (for explainability/audit). */
  matchedBy: Array<"exact" | "preferred" | "keyword" | "tag" | "embedding">;
  reasons: string[];
}

export interface SelectOptions {
  /** Free-text query — typically the subgoal description (+ goal text). */
  query: string;
  /** A planner-suggested skill id/name to prefer, if present. */
  preferredSkill?: string | null;
  /** Subgoal type, used as an extra keyword and a tag hint (e.g. "gather"). */
  type?: string;
  /** Cap the number of candidates returned. Default 5. */
  limit?: number;
  /** Require `status === "approved"` (default true). */
  requireApproved?: boolean;
  /** Optional embedding provider for semantic similarity. */
  embeddingProvider?: EmbeddingProvider;
}

const STOPWORDS = new Set([
  "the", "a", "an", "to", "of", "and", "or", "for", "in", "on", "at", "with",
  "is", "are", "be", "into", "from", "by", "as", "it", "this", "that", "your",
  "near", "small", "some", "any", "build", // "build" is a type, handled separately
]);

/** Tokenize text into lowercase alphanumeric terms, dropping stopwords/noise. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

/** The bag of searchable terms for a skill. */
function skillTerms(skill: SkillArtifactMeta): Set<string> {
  const parts: string[] = [skill.name, skill.description, skill.goalSchema.description];
  parts.push(...skill.tags);
  if (skill.goalSchema.parameters) parts.push(...Object.keys(skill.goalSchema.parameters));
  for (const ex of skill.examples) parts.push(ex.goal);
  return new Set(parts.flatMap(tokenize));
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * Rank skills for a query. Synchronous when no embedding provider is given.
 * Embedding similarity is additive and only applies when both the query embeds
 * to a vector and the skill already carries one (computed by a later phase).
 */
export async function selectSkills<T extends SkillArtifact>(
  skills: readonly T[],
  opts: SelectOptions,
): Promise<Array<SkillCandidate<T>>> {
  const requireApproved = opts.requireApproved ?? true;
  const eligible = skills.filter((s) => !requireApproved || s.status === "approved");

  const queryTerms = new Set([...tokenize(opts.query), ...(opts.type ? tokenize(opts.type) : [])]);
  const preferred = opts.preferredSkill ? norm(opts.preferredSkill) : null;

  // Optional: embed the query once and compare to any stored skill vectors.
  let queryVector: number[] | null = null;
  if (opts.embeddingProvider) {
    try {
      const [vec] = await opts.embeddingProvider.embed([opts.query]);
      queryVector = vec && vec.length ? vec : null;
    } catch {
      queryVector = null; // embeddings are best-effort; never block selection
    }
  }

  const candidates: Array<SkillCandidate<T>> = [];
  for (const skill of eligible) {
    const matchedBy: SkillCandidate<T>["matchedBy"] = [];
    const reasons: string[] = [];
    let score = 0;

    // 1) exact id / name match
    if (preferred === norm(skill.id) || preferred === norm(skill.name)) {
      score += 100;
      matchedBy.push("preferred");
      reasons.push(`preferred skill "${opts.preferredSkill}"`);
    }
    if (norm(opts.query) === norm(skill.name) || norm(opts.query) === norm(skill.id)) {
      score += 80;
      matchedBy.push("exact");
      reasons.push("exact name/id match");
    }

    // 2) keyword overlap
    const terms = skillTerms(skill);
    let overlap = 0;
    for (const q of queryTerms) if (terms.has(q)) overlap++;
    if (overlap > 0) {
      score += overlap * 5;
      matchedBy.push("keyword");
      reasons.push(`${overlap} keyword match(es)`);
    }

    // 3) tag match against the subgoal type (e.g. type "gather" -> tag "gather")
    if (opts.type && skill.tags.map(norm).includes(norm(opts.type))) {
      score += 10;
      matchedBy.push("tag");
      reasons.push(`tagged "${opts.type}"`);
    }

    // 4) optional embedding similarity
    if (queryVector && skill.embedding.vector && skill.embedding.vector.length) {
      const sim = cosineSimilarity(queryVector, skill.embedding.vector);
      if (sim > 0) {
        score += sim * 20;
        matchedBy.push("embedding");
        reasons.push(`embedding similarity ${sim.toFixed(2)}`);
      }
    }

    if (score > 0) candidates.push({ skill, score, matchedBy, reasons });
  }

  candidates.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return candidates.slice(0, opts.limit ?? 5);
}

/** Return the single best-matching skill, or null when nothing is adequate. */
export async function selectBestSkill<T extends SkillArtifact>(
  skills: readonly T[],
  opts: SelectOptions,
): Promise<SkillCandidate<T> | null> {
  const ranked = await selectSkills(skills, { ...opts, limit: 1 });
  return ranked[0] ?? null;
}
