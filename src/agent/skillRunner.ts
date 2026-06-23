/**
 * Skill execution backend.
 *
 * The run loop never executes a skill directly — it goes through a
 * {@link SkillRunner} so the *how* of execution is pluggable. Run 5 ships the
 * {@link MockSkillRunner}: it runs the in-process built-in {@link SkillEntry}
 * function against a {@link SkillContext} (a mock context, in a dry-run), so the
 * loop is exercised end-to-end with no Minecraft server and no code-eval. A live
 * runner (Mineflayer executor) and a sandboxed runner for generated skills are
 * future implementations of the same interface.
 *
 * Dry-run-first: the default mode is `"mock"`; live execution only ever happens
 * behind an explicit runner backed by a real bot.
 */

import { ActionError } from "../skills/errors.js";
import type { SkillContext } from "../skills/context.js";
import type { SkillArtifact } from "../skills/types.js";

export type SkillRunMode = "mock" | "live";

/** Executes a selected skill with the given params against a context. */
export interface SkillRunner {
  readonly mode: SkillRunMode;
  run(
    skill: SkillArtifact,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<Record<string, unknown> | void>;
}

/**
 * Runs built-in skills as in-process functions (a dry-run / mock execution).
 * A skill with no registered implementation raises a normalized error
 * indicating that generation or the live executor is required — it does NOT
 * attempt to eval the stored source.
 */
export class MockSkillRunner implements SkillRunner {
  readonly mode: SkillRunMode = "mock";

  constructor(
    private readonly impls: Readonly<
      Record<string, (ctx: SkillContext, params: Record<string, unknown>) => Promise<Record<string, unknown> | void>>
    >,
  ) {}

  run(
    skill: SkillArtifact,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<Record<string, unknown> | void> {
    const fn = this.impls[skill.id];
    if (!fn) {
      return Promise.reject(
        new ActionError(
          "RUNTIME_EXCEPTION",
          `No in-process implementation for skill "${skill.id}". Mock execution only runs built-ins; ` +
            `running arbitrary stored skills needs the sandboxed/live executor.`,
          { action: `run ${skill.id}` },
        ),
      );
    }
    return fn(ctx, params);
  }
}
