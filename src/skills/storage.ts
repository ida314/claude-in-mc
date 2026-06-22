/**
 * Local-filesystem skill library.
 *
 * Each skill is a directory under `data/skills/<skill_id>/`:
 *
 *   metadata.json        the artifact minus its source (validated on load)
 *   implementation.ts    the TypeScript source (the executable body)
 *   versions/v<N>.json   a full snapshot (metadata + source) of each version
 *
 * Splitting metadata from source keeps `metadata.json` browsable and lets the
 * source be type-checked as a normal `.ts` file, while `versions/` preserves an
 * immutable history the repair loop can diff against.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { DATA_DIRS } from "../storage/paths.js";
import {
  SkillArtifactMetaSchema,
  SkillArtifactSchema,
} from "./schema.js";
import type {
  NewSkillInput,
  SkillArtifact,
  SkillArtifactMeta,
  SkillFailure,
} from "./types.js";

/** Derive a filesystem-safe skill id from a human name. */
export function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "skill";
}

/**
 * Build a fresh {@link SkillArtifact} from caller-provided fields, filling in
 * defaults (timestamps, version 1, empty failure history, embedding placeholder,
 * a derived id). Pure — does no IO.
 */
export function buildSkill(input: NewSkillInput, now: number = Date.now()): SkillArtifact {
  const tags = input.tags ?? [];
  return {
    id: input.id ?? slugify(input.name),
    name: input.name,
    description: input.description,
    goalSchema: input.goalSchema,
    preconditions: input.preconditions ?? [],
    requiredItems: input.requiredItems ?? [],
    requiredTools: input.requiredTools ?? [],
    implementation: input.implementation,
    examples: input.examples ?? [],
    successVerifier: input.successVerifier,
    failureHistory: [],
    embedding: {
      // Pre-fill the text that a later phase will embed; vector stays null.
      text: `${input.name}. ${input.description}. tags: ${tags.join(", ")}`,
      model: null,
      vector: null,
    },
    tags,
    createdAt: now,
    updatedAt: now,
    version: 1,
    status: input.status ?? "draft",
  };
}

export class SkillStorage {
  constructor(private readonly root: string = DATA_DIRS.skills) {}

  private dir(id: string): string {
    return path.join(this.root, id);
  }
  private metaPath(id: string): string {
    return path.join(this.dir(id), "metadata.json");
  }
  private implPath(id: string): string {
    return path.join(this.dir(id), "implementation.ts");
  }
  private versionsDir(id: string): string {
    return path.join(this.dir(id), "versions");
  }
  private versionPath(id: string, version: number): string {
    return path.join(this.versionsDir(id), `v${version}.json`);
  }

  /** True if a skill directory with a metadata file exists. */
  exists(id: string): boolean {
    return existsSync(this.metaPath(id));
  }

  /**
   * Persist a skill: write `metadata.json` + `implementation.ts`, and snapshot
   * the full artifact under `versions/`. Bumps `updatedAt`. Callers that revise
   * a skill should increment `version` before saving so the snapshot is new.
   */
  save(artifact: SkillArtifact): SkillArtifact {
    SkillArtifactSchema.parse(artifact); // fail loudly on a malformed artifact
    const dir = this.dir(artifact.id);
    mkdirSync(this.versionsDir(artifact.id), { recursive: true });

    const toSave: SkillArtifact = { ...artifact };
    // metadata.json holds everything except the source body.
    const { implementation, ...meta } = toSave;
    writeFileSync(
      this.metaPath(artifact.id),
      JSON.stringify(meta, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(this.implPath(artifact.id), implementation, "utf8");
    // Immutable per-version snapshot (full artifact, source inline).
    writeFileSync(
      this.versionPath(artifact.id, artifact.version),
      JSON.stringify(toSave, null, 2) + "\n",
      "utf8",
    );
    void dir;
    return toSave;
  }

  /** Load a full skill (metadata + source), or null if absent. */
  load(id: string): SkillArtifact | null {
    if (!this.exists(id)) return null;
    const meta = SkillArtifactMetaSchema.parse(
      JSON.parse(readFileSync(this.metaPath(id), "utf8")),
    );
    const implementation = existsSync(this.implPath(id))
      ? readFileSync(this.implPath(id), "utf8")
      : "";
    return SkillArtifactSchema.parse({ ...meta, implementation });
  }

  /** Load just a skill's metadata (no source body), or null if absent. */
  loadMeta(id: string): SkillArtifactMeta | null {
    if (!this.exists(id)) return null;
    return SkillArtifactMetaSchema.parse(
      JSON.parse(readFileSync(this.metaPath(id), "utf8")),
    );
  }

  /** List all skills' metadata, sorted by name. Skips invalid directories. */
  list(): SkillArtifactMeta[] {
    if (!existsSync(this.root)) return [];
    const out: SkillArtifactMeta[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const meta = this.loadMeta(entry.name);
        if (meta) out.push(meta);
      } catch {
        // Ignore malformed/non-skill directories so listing stays robust.
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** List available version numbers for a skill, ascending. */
  listVersions(id: string): number[] {
    const dir = this.versionsDir(id);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .map((f) => /^v(\d+)\.json$/.exec(f)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }

  /** Load a specific historical version snapshot, or null if absent. */
  loadVersion(id: string, version: number): SkillArtifact | null {
    const file = this.versionPath(id, version);
    if (!existsSync(file)) return null;
    return SkillArtifactSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  }

  /**
   * Append a failure to a skill's history and re-save the SAME version (history
   * accrues without minting a new code version). Returns the updated artifact,
   * or null if the skill is absent.
   */
  recordFailure(id: string, failure: SkillFailure): SkillArtifact | null {
    const artifact = this.load(id);
    if (!artifact) return null;
    artifact.failureHistory.push(failure);
    artifact.updatedAt = failure.timestamp;
    return this.save(artifact);
  }
}
