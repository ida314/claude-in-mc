# claude-in-mc

A **local-first Minecraft agent framework**, inspired by [Voyager](https://voyager.minedojo.org/)'s
loop: environment feedback → execution errors → self-verification → automatic
skill improvement → a reusable skill library.

The system controls a Minecraft account through a [Mineflayer](https://github.com/PrismarineJS/mineflayer)
bot. It is designed to handle both **concrete** commands (`gather 64 oak logs`)
and **fuzzy/abstract** ones (`build a small starter house`).

> **Status:** foundation + safe skill/verification layers + the planning/run
> loop + the gated skill generator, sandbox, and repair loop + the live Mineflayer
> backend. Shipped so far: the project scaffold, config, core types, storage,
> logging, the CLI, the safety baseline, the Safe Skill API with anti-griefing
> protection, the skill library, structured observations, error normalization, the
> verifier subsystem (deterministic + fail-closed fuzzy), skill-promotion rules,
> seven approved built-in skills, a provider-agnostic LLM client, a strict-JSON
> planner (LLM + deterministic mock), a ranked skill selector, the agent run loop
> with rich run records, behind `ENABLE_SKILL_GENERATION` an LLM skill generator,
> static validation, a `node:vm` dry-run sandbox (with per-skill action + time
> budgets) and a skill repair loop with versioning, and — behind
> `ENABLE_LIVE_EXECUTION` — a live [Mineflayer](https://github.com/PrismarineJS/mineflayer)
> backend: connect/spawn/reconnect lifecycle, a no-dig pathfinder profile, and
> live Safe-API implementations that route every destructive action through the
> ProtectionService; a declarative **blueprint system** (palette + placements →
> materials estimate, build order, verification scan) behind `buildBlueprint`; a
> **World Oracle** extension point for seed/world intelligence (mock provider
> now, cubiomes-ready) whose answers are exploration HINTS to verify in-world;
> and an optional **Baritone backend** interface with a fail-closed placeholder
> (the default remains the Mineflayer pathfinder). Still to come: real
> embedding-based retrieval and a real Baritone/cubiomes integration. **Live
> execution is OFF by default — goals dry-run with mock execution, generated code
> runs only in the restricted sandbox, and the bot connects to a real server only
> when `ENABLE_LIVE_EXECUTION=true`.**

## Core architectural principle

- **LLMs plan**, generate candidate skills, repair skills, and judge fuzzy goals.
- **Deterministic typed tools execute** actions.
- Generated skills must pass **validation → sandboxing → execution feedback →
  verification** before being **promoted** into the reusable library.
- The LLM never controls Minecraft directly and never freely executes arbitrary
  code in the live bot.
- Generated skills propose a **verifier first, code second**.

## Safety baseline (read this)

The framework is meant to run unattended for long stretches on survival worlds.
By default it **must not** grief, dismantle, mine, clear, or path destructively
through user bases or protected builds.

- `ENABLE_WORLD_PROTECTION=true` (default) — destructive actions inside a
  protected region are blocked by the [`WorldGuard`](src/safety/guard.ts).
- `ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS=false` (default) — the only way to permit
  destructive actions inside protected regions. **Enable it only for a
  disposable test world you can afford to lose entirely.**
- `ENABLE_LIVE_EXECUTION=false` (default) — goals **dry-run** (plan only); the
  bot does not act in the world.
- `ENABLE_SKILL_GENERATION=false` (default) — the LLM cannot author new skills.

`npm run dev` prints the active flags and loudly warns on any unsafe
combination.

### Protected regions & blocks (anti-griefing)

The [`ProtectionService`](src/safety/protectionService.ts) is the layer that
keeps the agent from dismantling bases, farms, storage rooms, redstone, paths,
and portals. It sits **below** the LLM, inside the execution API: the
block-breaking and block-placing functions themselves refuse unsafe actions —
safety is never "the model remembering not to break the base."

- **Fail-closed by default.** If the service can't be sure a block is safe to
  break (unknown id/position, ambiguous surroundings), it does **not** break it.
- **Two layers of protection:**
  1. *Protected regions* — named cuboids per dimension, stored in
     `data/config/protected-regions.json`. Breaking/placing inside is denied.
  2. *Protected block types* — chests, doors, redstone, beds, furnaces,
     portals, etc. (matched by block family, so `bed` protects `white_bed` but
     never `bedrock`). Breaking one anywhere is denied.
- **Wood-harvest safeguards.** Gather/chop skills only take wood that looks like
  a *naturally generated tree* (connected leaves / a log column) and is **not**
  adjacent to base markers (chests, doors, torches, glass, beds, fences, stairs,
  slabs, redstone, furnaces, crafting tables). If nothing safe is nearby, the
  agent reports failure and suggests exploring farther rather than chopping the
  base. See [`selectHarvestableLogs`](src/safety/protectionService.ts).
- **Disposable-world override** requires **two keys**: config
  (`ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS=true`) **and** an explicit per-run option
  (`disableProtection`). Either one alone leaves protection on. Every denial and
  every bypass is written to `data/runs/<run_id>/protection-events.jsonl`.

`data/config/protected-regions.json` is **git-ignored** (it holds your base
coordinates). The tracked
[`protected-regions.example.json`](data/config/protected-regions.example.json)
documents the format; copy or `protect:import` it to get started.

```bash
# Define and inspect protected regions:
npm run protect:add -- --name main_base --dimension overworld \
                       --min "-100,-64,-100" --max "100,320,100" \
                       --tags "base,storage" --notes "Main base and farms"
npm run protect:list
npm run protect:check -- --pos "0,64,0" --dimension overworld
npm run protect:remove -- --name main_base
npm run protect:import -- --file data/config/protected-regions.example.json
#   ...add --replace to overwrite the existing set instead of merging.
```

## Safe Skill API & skill library

Generated skills never see the raw bot. They are handed a single typed
[`SkillContext`](src/skills/context.ts) — the **entire** surface they may touch
— and nothing else: no Mineflayer internals, no `fs`/`process`/network, no
`eval`, no `child_process`, no dynamic imports. A
[static screen](src/skills/sandbox.ts) (`scanForUnsafeCode`) rejects source that
tries to smuggle those in (mapped to the `UNSAFE_CODE` error); true VM isolation
lands in a later phase.

- **Protection is below the skill.** Every `SkillContext` method that can break,
  replace, or place blocks (`gatherBlock`, `clearArea`, `placeBlock`,
  `buildBlueprint`, and any replace) routes through the `ProtectionService`
  *before* mutating the world and **fails closed** when safety is uncertain.
  `gatherBlock` filters candidates and only takes safe natural trees;
  `clearArea` skips protected blocks/regions and reports the skipped positions;
  `buildBlueprint` refuses to clear protected blocks (and reports the skipped
  positions) unless the two-key override is active for that run. A skill
  physically cannot opt out.
- **Versioned skill artifacts.** Each skill is a rich artifact (goal schema,
  preconditions, required items/tools, implementation, examples, success
  verifier, failure history, embedding placeholder, version, and a
  `draft | testing | approved | deprecated` status). [`SkillStorage`](src/skills/storage.ts)
  persists it under `data/skills/<skill_id>/` as `metadata.json` +
  `implementation.ts`, with an immutable snapshot per version in `versions/`.
- **Structured observations.** After every action a
  [snapshot](src/skills/observations.ts) (position, dimension, health/hunger,
  inventory, equipped item, nearby blocks/entities, active task, last action,
  result, normalized error, chat) is appended to
  `data/runs/<run_id>/observations.jsonl`.
- **Normalized errors.** Raw failures are funneled through
  [`normalizeError`](src/skills/errors.ts) into a fixed code set
  (`PATHFINDING_FAILED`, `BLOCK_NOT_FOUND`, `TOOL_MISSING`, `TIMEOUT`,
  `PROTECTED_REGION_VIOLATION`, `UNSAFE_CODE`, … `UNKNOWN`) with a concrete
  repair hint, so the repair loop branches on stable categories.
- **Mock context for tests/dry-runs.** [`MockSkillContext`](src/skills/mockContext.ts)
  implements the full API against an in-memory [`MockWorld`](src/skills/mockWorld.ts),
  so skills run end-to-end — protection checks and all — without a server.

```bash
npm run skills:list                    # list library skills (status/version)
npm run skills:show <skill_id>         # artifact + verifier + failure history + impl
npm run skills:test <skill_id>         # run the verifier/self-test + promotion check
```

## Verification, promotion & built-in skills

A skill earns trust by **proving** it worked — and proving it did so without
griefing. That is the job of the [verifier subsystem](src/verify/) and the
[promotion rules](src/skills/promotion.ts).

- **Deterministic verifiers** are machine-checkable predicates over structured
  evidence: `verifyInventoryCount`, `verifyBlockPlaced`, `verifyReachedRegion`,
  `verifyBasicHouse` (walks the cuboid for walls/roof/door/interior/light/
  utility), and `verifyNoProtectionViolations` — the gate that fails if the
  attempt touched any protected region/block.
- **Fuzzy verifiers** judge abstract goals ("a starter house") by combining a
  structured world scan with an LLM rubric. They **never rely on the LLM
  alone** (a deterministic check is ANDed in), **fail closed** when the LLM
  output is malformed, and validate that output against a zod schema. A
  server-free `makeMockJudge` exercises the whole path in tests.
- **Promotion** moves a skill `draft → testing → approved`, one stage per clean
  pass. Promotion is **blocked** if verification fails *or* any protection
  violation occurred during the attempt, and a skill that **repeatedly** attempts
  protected actions is quarantined as `unsafe` (no longer auto-runnable).
- **Built-in skills.** Seven approved, hand-written skills ship as the worked
  examples a generated skill is modeled on, and call **only** the Safe Skill
  API: `gather_block`, `craft_item`, `navigate_to`, `place_block_line`,
  `build_simple_box_house`, `verify_inventory_count`, `verify_basic_house`. Each
  carries a server-free self-test that `npm run skills:test <id>` runs.

```bash
npm run skills:test build_simple_box_house   # build a house, verify it, check promotion
npm run skills:test gather_block             # gather wild logs and verify the inventory
```

## Planning & the agent run loop

A goal flows through a Voyager-like loop. The LLM (when used) **only plans** —
deterministic code selects skills, executes them, and verifies the result.

1. **Planner** ([`src/planner/`](src/planner/)) decomposes the goal into a
   strict, schema-validated [`Plan`](src/planner/types.ts): typed subgoals
   (`gather|craft|smelt|navigate|build|explore|verify|custom`) each with
   `success_criteria` + an optional `preferred_skill`, plus a
   `deterministic|fuzzy|hybrid` verification strategy. Every model response is
   validated and **fails closed** on malformed JSON. Two planners ship: an
   [LLM planner](src/planner/llmPlanner.ts) over any OpenAI-compatible endpoint
   (local or cloud) and a deterministic [mock planner](src/planner/mockPlanner.ts)
   used for offline runs and tests.
2. **LLM client** ([`src/llm/`](src/llm/)) is provider-agnostic: an
   [OpenAI-compatible HTTP client](src/llm/openai.ts) (no SDK, empty API key OK
   for local servers) and a scripted [`MockLlmClient`](src/llm/mock.ts) so the
   whole pipeline runs with **no network and no credentials**.
3. **Skill selector** ([`src/skills/selector.ts`](src/skills/selector.ts)) ranks
   the library's **approved** skills by exact id/name match, the planner's
   preferred-skill hint, keyword overlap (name/description/tags/goal-schema/
   examples), and an optional [embedding](src/skills/embeddings.ts) similarity.
   Embeddings are **optional and pluggable** — selection is fully functional
   without them.
4. **Skill runner** ([`src/skills/sandboxRunner.ts`](src/skills/sandboxRunner.ts))
   executes the selected skill. The default `DefaultSkillRunner` runs trusted
   built-ins in-process against a `MockSkillContext` and routes any other skill
   (e.g. a freshly generated one) through the restricted `SandboxSkillRunner`
   (**dry-run / mock by default**). The same loop drives a real bot when handed a
   [`LiveSkillRunner`](src/live/liveRunner.ts) + a live context factory (see
   [Live execution](#live-execution-mineflayer)); the execution backend is the
   only thing that changes.
5. If **no adequate skill** exists, the subgoal is flagged
   *skill-generation-needed*. The loop generates one **only** when
   `ENABLE_SKILL_GENERATION=true` **and** a generator is supplied; the candidate
   must clear every gate (see [Skill generation](#skill-generation-validation--sandbox)
   below) before it is selected and run.
6. **Verifier** checks each subgoal against its criteria, ANDed with a
   no-protection-violations gate — a subgoal that touched a protected region/block
   **fails verification**. On failure the
   [error analyzer](src/agent/errorAnalyzer.ts) summarizes the cause (bad pathing,
   missing item, incorrect recipe, unreachable target, timeout, fuzzy-goal
   failure, unsafe-code attempt, protected-region violation, …).
7. The loop repeats per subgoal up to the attempt cap, until the step budget is
   reached, then stores a rich [`AgentRunRecord`](src/agent/runRecord.ts):
   `run_id`, `user_goal`, `plan`, selected skills, generated skills, per-subgoal
   attempts (with verifier output + normalized error + analysis), observations,
   protection events, final result, and verifier output.

```bash
npm run goal -- "gather 16 oak logs"            # concrete: gather → verify
npm run goal -- "build a small starter house near spawn"  # fuzzy: gather → build → verify
npm run runs:show <run_id>                      # inspect the stored run record
```

## Skill generation, validation & sandbox

When a subgoal has no matching approved skill and `ENABLE_SKILL_GENERATION=true`,
the agent can author a new one — but only behind strict, fail-closed gates. The
LLM writes a proposal; **deterministic code decides whether it ever runs**.

1. **Generate** ([`src/skills/generator.ts`](src/skills/generator.ts)): the model
   returns one JSON object — skill metadata, preconditions, a **verifier
   proposal**, a **test-scenario proposal**, and TypeScript `code` wrapped in
   `export async function runSkill(ctx, goal): Promise<SkillResult>`. Critical
   rule: **verifiers first** — a proposal with no clear, machine-checkable success
   condition is rejected, never generated.
2. **Static validation** ([`src/skills/staticValidation.ts`](src/skills/staticValidation.ts)
   + [`sandbox.ts`](src/skills/sandbox.ts)) forbids `eval`/`Function`/`require`/
   dynamic `import`, `process`/`fs`/`net`/`http`/`child_process`, `globalThis`
   escapes, raw Mineflayer/bot internals, any `ProtectionService` bypass, and
   every value import (only `import type` survives). **Code that fails is never
   executed, and the attempt is logged** ([`unsafeAudit.ts`](src/skills/unsafeAudit.ts)).
3. **Sandbox dry-run** ([`src/skills/sandboxRunner.ts`](src/skills/sandboxRunner.ts)):
   the source is transpiled and run in a restricted `node:vm` context with **no
   ambient capability** (no `require`/`process`/`global`), a **per-skill action
   budget**, and a **wall-clock timeout**. The skill only touches the world
   through the `SkillContext`, which routes every mutation through the
   ProtectionService — so generated code **cannot** reach the bot or bypass
   protection.
4. **Verify + promote** ([`src/skills/generation.ts`](src/skills/generation.ts)):
   the proposed verifier checks the post-run state. A skill is promoted only when
   static validation passed, the test ran, the verifier succeeded, and **no
   protection violation or unsafe-code attempt occurred**.
5. **Repair** ([`src/skills/repair.ts`](src/skills/repair.ts)): a failing skill is
   sent back to the model with the goal, observations, normalized errors, verifier
   failure reasons, and any protection violations. Each patch is re-validated and
   re-sandboxed; the **version is incremented** (prior versions are preserved on
   disk). A skill that **repeatedly attempts protected actions** is **quarantined
   as `unsafe`** instead of being repaired forever.

Generation stays **off by default**. Even on, nothing acts in a live world — the
sandbox runs against the in-memory mock world.

## Live execution (Mineflayer)

Behind `ENABLE_LIVE_EXECUTION=true`, the agent drives a real
[Mineflayer](https://github.com/PrismarineJS/mineflayer) bot. The live backend
lives in [`src/live/`](src/live/) and is the production counterpart to the mock
context — same Safe Skill API, same protection guarantees, real world.

- **Typed bot boundary.** [`botTypes.ts`](src/live/botTypes.ts) defines a small
  `BotAdapter` — the *only* surface the executor uses. Nothing above it ever
  touches a raw Mineflayer `bot`, and the LLM cannot issue arbitrary Mineflayer
  calls: it proposes code against `SkillContext`, which is implemented in terms
  of these typed primitives. [`mineflayerAdapter.ts`](src/live/mineflayerAdapter.ts)
  is the single module that imports Mineflayer (lazily, so the project builds and
  tests fully offline); `mineflayer` + `mineflayer-pathfinder` are
  **optionalDependencies**.
- **Lifecycle.** [`LiveBot`](src/live/liveBot.ts) owns connect → spawn → ready →
  disconnect, with a conservative, opt-in reconnect (`MC_RECONNECT_ATTEMPTS`).
  `assertLiveExecutionEnabled` is the single chokepoint that refuses to connect
  unless the flag is on.
- **Safe pathing (no griefing).** [`configureSafeMovements`](src/live/movements.ts)
  pins the pathfinder profile so it **never breaks or places blocks** to make a
  path (`canDig=false`, no door-opening, no scaffolding, infinite dig cost). If a
  target is unreachable without digging, navigation **fails** rather than
  tunneling — it never breaks protected or uncertain terrain.
- **Protection below the skill, live too.** [`LiveSkillContext`](src/live/liveContext.ts)
  implements the full Safe API against the adapter and routes **every**
  destructive action (`gatherBlock`/`placeBlock`/`clearArea`/`buildBlueprint`/
  `craftItem`/`smeltItem`) through the `ProtectionService` before it touches the
  world, failing closed when uncertain — identical to the mock. `gatherBlock`
  filters candidates through the same natural-tree/base-adjacency safeguards, so
  the live bot never dismantles a player build. Crafting verifies item counts
  before and after and normalizes failures (`RECIPE_MISSING`/`CRAFTING_FAILED`).
- **Same observations.** Live runs write `data/runs/<run_id>/observations.jsonl`
  and `protection-events.jsonl` exactly like dry-runs.

```bash
# Use a DISPOSABLE test world. Connect and run a goal live:
ENABLE_LIVE_EXECUTION=true \
  MINECRAFT_HOST=localhost MINECRAFT_PORT=25565 MINECRAFT_USERNAME=AgentTest \
  npm run bot -- "gather 16 oak logs"

ENABLE_LIVE_EXECUTION=true npm run bot      # connect, report status, idle until Ctrl-C
```

Safe live-testing checklist: start `offline`-auth on a **local, disposable**
world; define your base as a protected region first (`npm run protect:add`);
leave `ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS=false`; watch
`data/runs/<run_id>/protection-events.jsonl`. Live integration tests
([`tests/live-integration.test.ts`](tests/live-integration.test.ts)) are
**skipped** unless `MC_TEST_HOST` is set, so the default suite stays mocked.

## Blueprints

Structures are described declaratively as a [`BlueprintSpec`](src/build/blueprint.ts)
— blueprint metadata, bounding dimensions, a **block palette** (short key → block
id), and a list of palette-keyed **placements** — and the framework derives the
rest:

- **Required-materials estimator** (`estimateMaterials`) — block id → count.
- **Build order** (`buildOrder`) — a simple bottom-up order (each layer before the
  one above), so a placement never floats above an un-built support.
- **Verification scan** (`scanBlueprint`) — walks the spec against the built world
  and reports present / missing / mismatched placements (matched by block family).
- **Resolution** (`toBlueprint`) — produces the concrete placement list the
  `buildBlueprint` Safe API consumes.

The blueprint module performs **no world mutation and bypasses no safety**: it
only produces the placement list, which `buildBlueprint` then applies **block by
block through the ProtectionService**. `buildBlueprint` refuses to clear protected
blocks and refuses to place inside protected regions (reporting each skipped
position) unless the two-key override is active for that named run. The
`build_simple_box_house` built-in authors a spec via `boxHouseBlueprint(...)` and
returns its estimated materials and bounds; `verify_basic_house` /
[`verifyBlueprint`](src/verify/deterministic.ts) scan those bounds. A build that
"succeeded" only by bypassing protection still **fails verification** when
`verifyBlueprint` is ANDed with `verifyNoProtectionViolations`.

A worked example lives at [`examples/blueprint.json`](examples/blueprint.json).

## World Oracle (seed/world intelligence)

The [`WorldOracle`](src/world/oracle.ts) is an extension point for seed/world
intelligence — `getNearestBiome`, `getNearestStructure`, `getResourceHint`,
`getBiomeAt`, `getSeedInfo`. **Answers are HINTS, never ground truth:**

- Nearest biome/structure answers guide **where to explore** (approximate).
- Resource answers are **heuristics** (ore Y-bands, surface strategies), not
  block-exact coordinates — the agent must branch-mine / search and **verify
  in-world** before acting. Every result carries a `confidence` and a `source`.

The shipped [`MockWorldOracle`](src/world/mockOracle.ts) fabricates deterministic,
explicitly low-confidence answers (real ore Y-bands; synthetic biome/structure
positions) without a real seed. The interface is shaped so a local seed tool
(e.g. **cubiomes** via a child process or WASM) can be dropped in later behind the
same methods, returning `confidence: "exact"` for queries it can actually compute.

## Baritone backend (optional, placeholder)

The default movement/mining backend is **always the Mineflayer pathfinder**. The
[`ExecutionBackend`](src/live/baritone.ts) interface (`navigateTo`,
`mineBlockType`, `buildSchematic`, `cancel`) leaves room for a future **Baritone**
long-range backend, but Baritone is **not required** and the shipped
`BaritoneBackend` is a **fail-closed placeholder**:

- Baritone is OFF by default (`ENABLE_BARITONE_BACKEND=false`) and is **never the
  default executor** even when enabled — `createExecutionBackend` always returns
  the Mineflayer backend and merely warns.
- Before delegating any task, the task area is checked against protected regions
  (`assertBaritoneTaskSafe`): an overlapping area is **refused** — no broad
  `#mine`/`#build` inside protected regions. Prefer coordinate-bounded tasks
  **outside** them.
- Baritone executes opaque commands and the placeholder **cannot enforce per-block
  protection**, so **destructive Baritone tasks fail closed** unless a future
  bridge proves block-level protection. Until then, bulk mining/building runs
  through the protection-gated Safe API (`gatherBlock`/`clearArea`/`buildBlueprint`).

## Examples

[`examples/`](examples/) ships tracked, illustrative artifacts for every format
the framework reads/writes: a [blueprint spec](examples/blueprint.json), a
[protected-regions config](examples/protected-regions.json), a full
[built-in skill artifact](examples/builtin-skill-metadata.json), and an
[example run](examples/example-run/) (`observations.jsonl` +
`protection-events.jsonl` + a trimmed summary). All coordinates are synthetic.

## Current limitations

- **Live execution is lightly exercised end-to-end.** It is verified offline via
  a fake adapter; smelt is best-effort, drop-collection after digging is
  best-effort, and `placeBlock` uses a simple reference-face heuristic. The live
  integration test is skipped unless `MC_TEST_HOST` is set.
- **No real Baritone or cubiomes integration.** Both ship as interfaces +
  placeholders/mocks; the World Oracle's answers are synthetic, and the Baritone
  backend is fail-closed and unattached.
- **Embeddings are a placeholder.** Skill retrieval works without them; real
  embedding-based retrieval is future work.
- **Sandbox is `node:vm`, not a true VM/process isolate.** Generated code is
  statically screened and budgeted, but stronger isolation is a later phase.
- **Build order is intentionally simple** (bottom-up); it is not dependency-aware
  (e.g. scaffolding for overhangs).

## Next milestones

- Real seed intelligence (cubiomes) behind the `WorldOracle` interface, returning
  `confidence: "exact"` for biome/structure queries.
- A real Baritone bridge that can prove per-block protection (or remains
  fail-closed for destructive tasks).
- Embedding-backed skill retrieval; schematic import/export for blueprints.
- Hardened isolation for generated skills; broader live-world validation.

## Requirements

- Node.js >= 20 (developed on Node 25)
- An OpenAI-compatible LLM endpoint for later phases (defaults target a local
  server such as LM Studio / Ollama at `http://localhost:1234/v1`)

## Setup

```bash
npm install
cp .env.example .env   # then edit .env — never commit it
```

## Usage

```bash
npm run dev                            # config + safety status (health check)
npm run goal -- "gather 16 oak logs"   # plan & dry-run a concrete goal
npm run goal -- "build a small starter house"   # fuzzy goal
ENABLE_LIVE_EXECUTION=true npm run bot -- "gather 16 oak logs"  # run live (disposable world!)
npm run skills:list                    # list skills in the local library
npm run skills:show <skill_id>         # show a skill artifact, verifier + history
npm run skills:test <skill_id>         # run a skill's verifier/self-test + promotion
npm run runs:show <run_id>             # show a persisted run record

npm run protect:list                   # list protected regions (anti-griefing)
npm run protect:check -- --pos "0,64,0" --dimension overworld
```

See [Protected regions & blocks](#protected-regions--blocks-anti-griefing) for
the full set of `protect:*` commands.

Quality gates:

```bash
npm run typecheck   # strict tsc, no emit
npm test            # node:test suite (via tsx)
npm run build       # emit JS to dist/
```

## Project layout

```
src/
  index.ts          # `npm run dev` entrypoint (boot + status)
  cli/              # argument parsing + command dispatch
    index.ts              # goal/skills/runs/protect command dispatch
    bot.ts                # `npm run bot` — connect a live bot + run a goal
  config/           # env-driven config loading + safety audit (zod)
  types/            # core shared types (the cross-layer contracts)
  schemas.ts        # zod validators for persisted/exchanged artifacts
  logger/           # leveled logger with optional JSONL sink
  storage/          # data-dir layout + append-only JSONL store
  llm/              # provider-agnostic LLM client (OpenAI-compatible + mock)
    types.ts              # LlmClient interface + ChatRequest/Response + LlmError
    openai.ts             # OpenAI-compatible HTTP client (fetch, no SDK)
    mock.ts               # scripted MockLlmClient (no network/credentials)
  planner/          # goal -> strict, validated Plan
    schema.ts             # strict plan JSON schema + fail-closed parsePlan
    llmPlanner.ts         # LLM-backed planner (fails closed on bad output)
    mockPlanner.ts        # deterministic decomposition for offline runs/tests
  agent/            # goal parsing + the Voyager-like run loop
    goalParser.ts         # concrete vs fuzzy classification + target extraction
    loop.ts               # plan -> select -> (generate) -> run -> verify -> record
    skillRunner.ts        # SkillRunner interface + MockSkillRunner (built-ins)
    errorAnalyzer.ts      # normalized error -> loop failure categories
    runRecord.ts          # rich AgentRunRecord model + zod schema + IO
    runner.ts  store.ts   # legacy Phase-1 runner + library/run reads
  safety/           # anti-griefing: ProtectionService, regions, block rules
    protectionService.ts  # canBreakBlock/canPlaceBlock + harvest filtering
    regions.ts            # protected-region model + config persistence
    blocks.ts             # block-family matching + base-marker heuristics
    factory.ts            # build a ProtectionService from config + run options
    protectionEvents.ts   # per-run protection-events.jsonl writer
    guard.ts              # WorldGuard (baseline region guard)
  skills/           # safe execution boundary for generated skills
    context.ts            # the typed Safe Skill API (SkillContext)
    mockContext.ts        # MockSkillContext (server-free, protection-checked)
    mockWorld.ts          # in-memory voxel world for tests/dry-runs
    storage.ts            # versioned SkillStorage (metadata/impl/versions)
    types.ts  schema.ts   # skill artifact model + zod validators
    observations.ts       # structured observation logging
    errors.ts             # NormalizedError codes + normalizeError + hints
    sandbox.ts            # static unsafe-code screen (UNSAFE_CODE gate)
    staticValidation.ts   # import allow-list + runSkill check + unsafe screen
    sandboxRunner.ts      # node:vm dry-run sandbox (action/time budgets) + runners
    generator.ts          # LLM skill generator (verifier-first, fail-closed)
    repair.ts             # LLM repair: patch + version bump + Safe-API boundary
    generation.ts         # gated generate→validate→sandbox-test→promote + repair loop
    unsafeAudit.ts        # append-only log of rejected unsafe-code attempts
    promotion.ts          # draft→testing→approved rules + unsafe quarantine
    selector.ts           # ranked skill retrieval (exact/keyword/tag/embedding)
    embeddings.ts         # optional, pluggable embedding provider interface
    builtins/             # 7 approved built-in skills + self-tests + impl registry
  verify/           # self-verification: did the skill/goal actually succeed?
    types.ts              # the uniform Verifier interface + VerifierResult
    deterministic.ts      # inventory/block/region/house/no-violation verifiers
    fuzzy.ts              # LLM-rubric verifier (fails closed) + mock judge
  build/            # declarative blueprint system
    blueprint.ts          # BlueprintSpec + materials estimator/build order/scan/resolve
  world/            # seed/world intelligence (HINTS, not truth)
    oracle.ts             # WorldOracle interface (biome/structure/resource/seed)
    mockOracle.ts         # deterministic mock provider (cubiomes-ready)
  live/             # live Mineflayer backend (behind ENABLE_LIVE_EXECUTION)
    botTypes.ts           # typed BotAdapter boundary + inventory/conn conversions
    movements.ts          # safe (no-dig, no-place) pathfinder movement profile
    liveContext.ts        # LiveSkillContext: Safe API over a real bot, protection-gated
    mineflayerAdapter.ts  # the ONLY Mineflayer import (lazy) + connect/spawn session
    liveBot.ts            # connect/spawn/ready/disconnect/reconnect lifecycle manager
    liveRunner.ts         # LiveSkillRunner (mode "live"): built-ins + sandboxed skills
    baritone.ts           # ExecutionBackend iface + Mineflayer default + fail-closed Baritone
tests/              # node:test suites
examples/           # tracked sample artifacts (blueprint, regions, skill, run logs)
data/               # local-first state (git-ignored)
  skills/  runs/  logs/  world-cache/  config/
  skills/<skill_id>/metadata.json        # skill artifact (impl + versions/ alongside)
  skills/_unsafe-attempts.jsonl          # audit log of rejected unsafe generated code
  config/protected-regions.json          # your regions (git-ignored)
  config/protected-regions.example.json  # format reference (tracked)
  runs/<run_id>/protection-events.jsonl  # denied/bypassed actions per run
  runs/<run_id>/observations.jsonl       # structured per-action observations
```

## Configuration

All configuration is environment-driven; see [`.env.example`](.env.example) for
the full list and defaults. Secrets (API keys, account names, server IPs) live
only in `.env` / the process environment and are never persisted or logged.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MINECRAFT_HOST` / `MINECRAFT_PORT` | `localhost` / `25565` | Server target |
| `MINECRAFT_USERNAME` / `MINECRAFT_AUTH` | `Agent` / `offline` | Identity & auth mode |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | local / — / `local-model` | Planner LLM |
| `EMBEDDING_BASE_URL` / `EMBEDDING_MODEL` | local / nomic | Skill retrieval |
| `MAX_SKILL_REPAIR_ATTEMPTS` / `MAX_GOAL_STEPS` | `3` / `20` | Loop limits |
| `ENABLE_SKILL_GENERATION` | `false` | Allow LLM-authored skills |
| `ENABLE_LIVE_EXECUTION` | `false` | Allow real world actions |
| `ENABLE_BARITONE_BACKEND` | `false` | Long-range pathing backend |
| `ENABLE_WORLD_PROTECTION` | `true` | Enforce protected regions |
| `ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS` | `false` | Disposable-world override |

## License

Unlicensed / private (Phase 1). To be decided.
