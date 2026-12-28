# Playbook: `define` — Derive Per-Change Acceptance Gates (Checkpoint 1)

Goal: Before coding a non-trivial feature or change, turn the available context into concrete, falsifiable deterministic acceptance gates beyond baseline CI — locking them outside Git tracking and away from the repository's monotonic baseline ratchet.

Works **standalone** in any repository (zero external governance framework required) and accepts context handed off by an upstream workflow when present.

## When to Run vs. Skip

- **Run `define`** for new features, behavioral changes, bug fixes with non-obvious edge cases, or API/config/state contract changes where baseline CI alone only guards old invariants.
- **Skip `define`** for trivial typo, formatting, comment, or semantics-preserving edits that introduce no new deterministic behavior — proceed directly to standard baseline [`verify`](verify.md).

## Step 1: Gather Context & Inspect Baseline Read-Only

1. Read whatever context is currently available — standalone (Issue description, design notes, PR intent, conversation requirements) or upstream-supplied alignment materials. Do not require a fixed upstream document layout.
2. Inspect the repository, optional project-local `rules.md` (see [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-optional)), test tooling, and existing baseline gates (`trust-gates.json` / CI workflows / test suites) read-only so new change gates honor project authoring boundaries and complement rather than duplicate existing checks.
3. If critical acceptance behavior is ambiguous or contradictory, clarify with the human owner (or upstream caller) before writing gates — never guess expected behavior.

## Step 2: Derive Falsifiable Per-Change Gates

Define minimal, runnable deterministic checks that fail if the change misses real-world requirements:
- **Happy path**: real built artifacts, CLI commands, endpoints, or state transitions exercising the requested behavior end-to-end.
- **Negative & error paths**: invalid inputs, permission/auth denials, rejected transitions, and fail-closed errors.
- **Edge, network, & degraded conditions**: timeouts, retries, max-attempt bounds, empty/boundary inputs, partial failures, or backward-compatibility fixtures that baseline CI does not cover.

Keep each check **falsifiable** (clear exit code / assertion / observable threshold, never placeholder commands). Do **not** force premature permanent-vs-temporary classification during `define` — whether a check should be promoted into tracked tests, promoted into a permanent gate, or retired as a one-off is decided at Checkpoint 2 ([`verify`](verify.md)) after real implementation and execution evidence exist.

## Step 3: Write Outside Git Tracking & Lock `change_gates_hash`

1. Write the per-change gate spec as JSON (`{ "version": 1, "gates": [ { "id": "CHG:...", "command": "...", "budgetMs": 15000 } ] }`; see [gate rules §4](../references/gate-rules.md#4-per-change-acceptance-gates---change-gates---expected-change-hash)) — **never** edit `trust-gates.json` mid-feature for temporary per-change checks:
   - *In-repo*: write to a gitignored scratch path (e.g., `.trust-gates/runtime/change-gates.json` inside an ignored scratch directory — or a caller-provided gitignored/external path — per [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-optional)). Keep any disposable helper scripts in the same ignored scratch directory so they remain untracked and gitignored.
   - *External `--workspace` mode*: write inside `<ext-dir>` (e.g., `<ext-dir>/change-gates.json`), keeping **0 files** inside `<target>` and `.git/`.
2. Validate the file and compute its locked `change_gates_hash` read-only with `gate-check.mjs`:
   - In-repo: `node <gate-check.mjs> --repo <target> --change-gates <path>`
   - External: `node <gate-check.mjs> --repo <target> --workspace <ext-dir> --change-gates <path>`
3. Record and confirm the gate list + returned 16-hex `change_gates_hash` with the human owner (or return them to the upstream caller) before implementation starts. Pass both `--change-gates <path>` and `--expected-change-hash <hash>` to [`verify`](verify.md) at Checkpoint 2 so silent mid-feature edits fail closed.
