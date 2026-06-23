/**
 * Restricted execution sandbox for generated skills.
 *
 * A generated skill's stored source is TypeScript that exports
 * `runSkill(ctx, goal)`. To run it without a Minecraft server and without giving
 * it any ambient capability, we:
 *
 *   1. Statically validate the source (see {@link validateGeneratedSkill}) and
 *      REFUSE to run anything that fails — fail-closed.
 *   2. Transpile the TypeScript to CommonJS (types stripped) with the bundled
 *      `typescript` compiler.
 *   3. Execute it inside a {@link import("node:vm").Context} that has no
 *      `require`, no `process`, no `global`, no `fetch` — only the standard JS
 *      intrinsics plus the `module`/`exports` shim. The skill can therefore only
 *      reach the world through the {@link SkillContext} we hand it.
 *   4. Wrap that context so every world-mutating call counts against a per-skill
 *      action budget, and race the whole run against a wall-clock timeout.
 *
 * The `vm` context is NOT a hardened security boundary on its own — it is the
 * runtime half of a defense-in-depth pair with the static screen. Generated
 * skills never receive the bot object; the mock (and future live) context routes
 * every destructive action through the ProtectionService and fails closed.
 */

import vm from "node:vm";

import ts from "typescript";

import { ActionError } from "./errors.js";
import { validateGeneratedSkill } from "./staticValidation.js";
import type { SkillContext, SkillGoal, SkillResult } from "./context.js";
import type { SkillArtifact } from "./types.js";
import type { SkillRunner, SkillRunMode } from "../agent/skillRunner.js";
import { MockSkillRunner } from "../agent/skillRunner.js";

/** Resource limits enforced on a sandboxed skill run. */
export interface SandboxLimits {
  /** Maximum number of world-mutating Safe API calls per run. */
  maxActions: number;
  /** Wall-clock budget for the whole run, in milliseconds. */
  timeoutMs: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  maxActions: 64,
  timeoutMs: 5_000,
};

/**
 * Safe API methods that count toward the action budget. Read-only perception
 * (getInventory/scanArea/…) and IO (say/logObservation) are not metered.
 */
const ACTION_METHODS: ReadonlySet<string> = new Set([
  "navigateTo",
  "gatherBlock",
  "clearArea",
  "craftItem",
  "smeltItem",
  "equipBestTool",
  "placeBlock",
  "buildBlueprint",
]);

/** Transpile generated TypeScript to CommonJS, stripping types. */
function transpile(source: string): string {
  const out = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      isolatedModules: true,
      removeComments: false,
    },
    reportDiagnostics: false,
  });
  return out.outputText;
}

/**
 * Wrap a {@link SkillContext} so each world-mutating call increments a shared
 * counter and throws once the action budget is exceeded. Read-only methods pass
 * through unchanged.
 */
export function wrapContextWithLimits(
  ctx: SkillContext,
  limits: SandboxLimits,
  counter: { count: number },
): SkillContext {
  return new Proxy(ctx, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      const name = typeof prop === "string" ? prop : "";
      if (ACTION_METHODS.has(name)) {
        return (...args: unknown[]): unknown => {
          counter.count++;
          if (counter.count > limits.maxActions) {
            throw new ActionError(
              "RUNTIME_EXCEPTION",
              `skill exceeded its action budget of ${limits.maxActions} world-mutating calls`,
              { action: name },
            );
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  }) as SkillContext;
}

/** Race a promise against a wall-clock timeout that rejects with TIMEOUT. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ActionError("TIMEOUT", `skill exceeded its ${ms}ms time budget`));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Validate and coerce whatever runSkill returned into a {@link SkillResult}. */
function coerceResult(raw: unknown): SkillResult {
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.success === "boolean" && typeof o.summary === "string") {
      const result: SkillResult = { success: o.success, summary: o.summary };
      if (Array.isArray(o.observations)) {
        result.observations = o.observations.map((x) => String(x));
      }
      if (o.data && typeof o.data === "object") {
        result.data = o.data as Record<string, unknown>;
      }
      return result;
    }
  }
  throw new ActionError(
    "RUNTIME_EXCEPTION",
    "runSkill did not return a valid SkillResult { success: boolean, summary: string }",
  );
}

/**
 * Compile, sandbox, and run generated `runSkill` source against a context.
 * Assumes the source has already passed {@link validateGeneratedSkill}; callers
 * that have not validated should use {@link SandboxSkillRunner} which validates
 * first. Throws a normalized {@link ActionError} on compile/runtime/timeout/
 * limit failures.
 */
export async function runInSandbox(
  source: string,
  ctx: SkillContext,
  goal: SkillGoal,
  limits: SandboxLimits = DEFAULT_SANDBOX_LIMITS,
): Promise<SkillResult> {
  const js = transpile(source);

  // A minimal CommonJS shim and NOTHING else: no require/process/global/fetch.
  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj };
  const sandbox: Record<string, unknown> = { exports: exportsObj, module: moduleObj };
  const context = vm.createContext(sandbox, { name: "skill-sandbox" });

  let script: vm.Script;
  try {
    script = new vm.Script(js, { filename: "generated-skill.js" });
  } catch (err) {
    throw new ActionError(
      "TYPECHECK_FAILED",
      `generated skill failed to compile: ${(err as Error).message}`,
    );
  }

  try {
    // Defining the module body is synchronous; the timeout guards a pathological
    // top-level loop. The async work happens when we call runSkill below.
    script.runInContext(context, { timeout: limits.timeoutMs });
  } catch (err) {
    throw new ActionError(
      "RUNTIME_EXCEPTION",
      `error while loading the generated skill: ${(err as Error).message}`,
    );
  }

  const runSkill =
    (moduleObj.exports as Record<string, unknown>).runSkill ?? exportsObj.runSkill;
  if (typeof runSkill !== "function") {
    throw new ActionError(
      "RUNTIME_EXCEPTION",
      "generated skill does not export a runSkill function",
    );
  }

  const counter = { count: 0 };
  const wrapped = wrapContextWithLimits(ctx, limits, counter);

  const raw = await withTimeout(
    Promise.resolve(
      (runSkill as (c: SkillContext, g: SkillGoal) => unknown)(wrapped, goal),
    ),
    limits.timeoutMs,
  );
  return coerceResult(raw);
}

/**
 * A {@link SkillRunner} that executes a skill's STORED SOURCE in the restricted
 * sandbox. It validates statically first and refuses (UNSAFE_CODE) to run code
 * that fails — generated code is never executed when static validation fails.
 */
export class SandboxSkillRunner implements SkillRunner {
  readonly mode: SkillRunMode = "mock";

  constructor(private readonly limits: SandboxLimits = DEFAULT_SANDBOX_LIMITS) {}

  async run(
    skill: SkillArtifact,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<Record<string, unknown> | void> {
    const validation = validateGeneratedSkill(skill.implementation);
    if (!validation.valid) {
      throw new ActionError(
        "UNSAFE_CODE",
        `refusing to execute "${skill.id}": ${validation.violations.join("; ")}`,
        { action: `run ${skill.id}` },
      );
    }
    const goal: SkillGoal = { description: skill.description, params };
    const result = await runInSandbox(skill.implementation, ctx, goal, this.limits);
    // Surface the SkillResult fields plus any data so the loop's verifier (and
    // record) can read structured output (e.g. a build skill's bounds).
    return {
      ...(result.data ?? {}),
      success: result.success,
      summary: result.summary,
      observations: result.observations ?? [],
    };
  }
}

/**
 * The default local runner: built-ins execute as trusted in-process functions
 * (no eval), and any other skill (e.g. a freshly generated one with stored
 * source) is executed in the {@link SandboxSkillRunner}. This keeps fast,
 * trusted built-ins on the direct path while routing generated code through the
 * restricted sandbox.
 */
export class DefaultSkillRunner implements SkillRunner {
  readonly mode: SkillRunMode = "mock";
  private readonly builtinRunner: MockSkillRunner;
  private readonly sandboxRunner: SandboxSkillRunner;

  constructor(
    impls: Readonly<
      Record<
        string,
        (ctx: SkillContext, params: Record<string, unknown>) => Promise<Record<string, unknown> | void>
      >
    >,
    limits: SandboxLimits = DEFAULT_SANDBOX_LIMITS,
  ) {
    this.builtinRunner = new MockSkillRunner(impls);
    this.sandboxRunner = new SandboxSkillRunner(limits);
    this.impls = impls;
  }

  private readonly impls: Readonly<Record<string, unknown>>;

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
