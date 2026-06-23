/**
 * The live {@link SkillRunner}.
 *
 * Identical execution policy to {@link import("../skills/sandboxRunner.js").DefaultSkillRunner}
 * — trusted built-ins run in-process, generated skills run in the restricted
 * sandbox — but it reports `mode: "live"` so the run record correctly marks the
 * run as having acted in the world. The {@link SkillContext} it is handed is a
 * {@link import("./liveContext.js").LiveSkillContext}, so every Safe API call
 * (and thus every destructive action) is still ProtectionService-gated.
 */

import type { SkillContext } from "../skills/context.js";
import type { SkillArtifact } from "../skills/types.js";
import type { SkillRunner, SkillRunMode } from "../agent/skillRunner.js";
import { MockSkillRunner } from "../agent/skillRunner.js";
import {
  SandboxSkillRunner,
  DEFAULT_SANDBOX_LIMITS,
  type SandboxLimits,
} from "../skills/sandboxRunner.js";

type BuiltinImpl = (
  ctx: SkillContext,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown> | void>;

export class LiveSkillRunner implements SkillRunner {
  readonly mode: SkillRunMode = "live";
  private readonly builtinRunner: MockSkillRunner;
  private readonly sandboxRunner: SandboxSkillRunner;
  private readonly impls: Readonly<Record<string, BuiltinImpl>>;

  constructor(
    impls: Readonly<Record<string, BuiltinImpl>>,
    limits: SandboxLimits = DEFAULT_SANDBOX_LIMITS,
  ) {
    this.builtinRunner = new MockSkillRunner(impls);
    this.sandboxRunner = new SandboxSkillRunner(limits);
    this.impls = impls;
  }

  run(
    skill: SkillArtifact,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<Record<string, unknown> | void> {
    if (this.impls[skill.id]) {
      return this.builtinRunner.run(skill, params, ctx);
    }
    return this.sandboxRunner.run(skill, params, ctx);
  }
}
