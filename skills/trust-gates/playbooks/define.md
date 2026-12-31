# Playbook: `define` — Derive Per-Change Acceptance Gates (Checkpoint 1)

Goal: Before coding a non-trivial feature or change, turn the available context into concrete, falsifiable deterministic acceptance gates beyond baseline CI — locking them outside Git tracking and away from the repository's monotonic baseline ratchet.

Works **standalone** in any repository (zero external governance framework required) and accepts context handed off by an upstream workflow when present.

## When to Run vs. Skip

- **Run `define`** for new features, behavioral changes, bug fixes with non-obvious edge cases, or API/config/state contract changes where baseline CI alone only guards old invariants.
- **Skip `define`** for trivial typo, formatting, comment, or semantics-preserving edits that introduce no new deterministic behavior — proceed directly to standard baseline [`verify`](verify.md).

## Step 1: Gather Context & Inspect Baseline Read-Only

1. Read whatever context is currently available — standalone (Issue description, design notes, PR intent, conversation requirements) or upstream-supplied alignment materials. Do not require a fixed upstream document layout.
2. Inspect the repository, optional project-local `rules.md` / `rulesFile` (per [harness/project-config.md §5](../harness/project-config.md#5-deterministic-project-local-authoring-rules-rulesfile--rulesmd) and [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-scope-precedence--non-overridable-floor)), test tooling, and existing baseline gates (`<state-root>/config.json` / CI workflows / test suites) read-only so new change gates honor project authoring boundaries and complement rather than duplicate existing checks.
3. If critical acceptance behavior is ambiguous or contradictory, clarify with the human owner (or upstream caller) before writing gates — never guess expected behavior.

## Step 2: Derive Falsifiable Per-Change Gates

Define minimal, runnable deterministic checks that fail if the change misses real-world requirements:
- **Happy path**: real built artifacts, CLI commands, endpoints, or state transitions exercising the requested behavior end-to-end.
- **Negative & error paths**: invalid inputs, permission/auth denials, rejected transitions, and fail-closed errors.
- **Edge, network, & degraded conditions**: timeouts, retries, max-attempt bounds, empty/boundary inputs, partial failures, or backward-compatibility fixtures that baseline CI does not cover.

Keep each check **falsifiable** (clear exit code / assertion / observable threshold, never placeholder commands). Do **not** force premature permanent-vs-temporary classification during `define` — whether a check should be promoted into tracked tests, promoted into a permanent gate, or retired as a one-off is decided at Checkpoint 2 ([`verify`](verify.md)) after real implementation and execution evidence exist.

## Step 3: Write Outside Git Tracking & Lock `change_gates_hash`

1. Write the per-change gate spec conforming to [`change-gates.schema.json`](../assets/templates/change-gates.schema.json) (`{ "version": 1, "gates": [ { "id": "CHG:...", "command": "...", "budgetMs": 15000 } ] }`; see [gate rules §4](../references/gate-rules.md#4-per-change-acceptance-gates---change-gates---expected-change-hash)) — **never** edit `<state-root>/config.json` mid-feature for temporary per-change checks. Because `change_gates_hash` binds only the raw `change-gates.json` bytes (not external mutable helper scripts or fixtures), prefer self-contained commands or assert helper/fixture digests inside the locked command:
   - *In-repo*: write inside the ignored `.trust-gates/runtime/` directory (e.g., `.trust-gates/runtime/change-gates.json`, automatically ignored by `.trust-gates/.gitignore`) or a caller-provided gitignored/external path. Keep any disposable helper scripts in the same ignored runtime directory so they never dirty `working_tree_hash`.
   - *External mode*: write inside the active worktree's `<external-dir>/runtime/` (or `<external-dir>/worktrees/<worktree-key>/runtime/`), keeping **0 files** inside `<target>` and `.git/`.
2. Validate the file and compute its locked `change_gates_hash` read-only with [`gate-check.mjs`](../scripts/gate-check.mjs):
   - In-repo: `node <trust-gates-skill-dir>/scripts/gate-check.mjs --repo <target> --change-gates <path>`
   - External: `node <trust-gates-skill-dir>/scripts/gate-check.mjs --repo <target> --external [--workspace <ext-dir>] --change-gates <path>`
3. Record and confirm the gate list + returned 16-hex `change_gates_hash` with the human owner (or return them to the upstream caller) before implementation starts. Formal Checkpoint-2 verification in [`verify`](verify.md) **requires** both `--change-gates <path>` and `--expected-change-hash <hash>` so silent mid-feature edits fail closed.
