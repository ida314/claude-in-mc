# claude-in-mc

A **local-first Minecraft agent framework**, inspired by [Voyager](https://voyager.minedojo.org/)'s
loop: environment feedback → execution errors → self-verification → automatic
skill improvement → a reusable skill library.

The system controls a Minecraft account through a [Mineflayer](https://github.com/PrismarineJS/mineflayer)
bot. It is designed to handle both **concrete** commands (`gather 64 oak logs`)
and **fuzzy/abstract** ones (`build a small starter house`).

> **Status:** Phase 1 — foundation only. This phase ships the project
> scaffold, configuration, core types, storage, logging, a CLI shell, and the
> safety baseline. The Mineflayer executor, LLM planner, skill generator, and
> verifier backends arrive in later phases. **Nothing here connects to a live
> server or runs LLM-authored code yet.**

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
  replace, or place blocks (`gatherBlock`, `placeBlock`, `buildBlueprint`, and
  any replace) routes through the `ProtectionService` *before* mutating the
  world and **fails closed** when safety is uncertain. `gatherBlock` filters
  candidates and only takes safe natural trees; `buildBlueprint` refuses to
  clear protected blocks (and reports the skipped positions) unless the two-key
  override is active for that run. A skill physically cannot opt out.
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
npm run skills:list                    # list library skills
npm run skills:show <skill_id>         # full artifact + implementation + versions
```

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
npm run skills:list                    # list skills in the local library
npm run skills:show <skill_id>         # show a skill artifact + version history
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
  config/           # env-driven config loading + safety audit (zod)
  types/            # core shared types (the cross-layer contracts)
  schemas.ts        # zod validators for persisted/exchanged artifacts
  logger/           # leveled logger with optional JSONL sink
  storage/          # data-dir layout + append-only JSONL store
  agent/            # goal parsing, mock planner/runner, library/run reads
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
tests/              # node:test suites
data/               # local-first state (git-ignored)
  skills/  runs/  logs/  world-cache/  config/
  skills/<skill_id>/metadata.json        # skill artifact (impl + versions/ alongside)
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
