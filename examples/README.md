# Examples

Tracked, illustrative artifacts that document the formats the framework reads
and writes. They are **samples**, not live state — real per-run data lives under
the git-ignored `data/` tree.

| File | What it shows |
| --- | --- |
| [`blueprint.json`](blueprint.json) | A [`BlueprintSpec`](../src/build/blueprint.ts): metadata, dimensions, a block palette, and palette-keyed placements. `toBlueprint()` resolves it into the placement list the protection-gated `buildBlueprint` Safe API applies. |
| [`protected-regions.json`](protected-regions.json) | A region config (overworld base + nether hub) plus the protected block-type families. Copy to `data/config/protected-regions.json` or `npm run protect:import -- --file examples/protected-regions.json`. |
| [`builtin-skill-metadata.json`](builtin-skill-metadata.json) | A full skill artifact (the `gather_block` built-in): goal schema, preconditions, implementation, examples, success verifier, failure history, embedding placeholder, version, status. |
| [`example-run/observations.jsonl`](example-run/observations.jsonl) | Structured per-action observations, exactly as written to `data/runs/<run_id>/observations.jsonl`. |
| [`example-run/protection-events.jsonl`](example-run/protection-events.jsonl) | A denied destructive action (chopping wood adjacent to a base chest), as written to `data/runs/<run_id>/protection-events.jsonl`. |
| [`example-run/run-summary.json`](example-run/run-summary.json) | A trimmed run summary. Inspect a real, full run record with `npm run runs:show <run_id>`. |

> Coordinates here are synthetic. Never commit real base coordinates, server
> IPs, or account names — `data/config/protected-regions.json` is git-ignored
> for exactly that reason.
