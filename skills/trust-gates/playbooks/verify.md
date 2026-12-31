# Playbook: `verify` — Receipt-Backed Change Verification (Checkpoint 2)

Goal: Replace subjective sign-off with deterministic checks and tree-bound receipts before final code review — running baseline regression gates plus any locked per-change gates from [`define`](define.md), then recommending what to promote vs. retire.

## Step 1: Pre-Flight & Monotonic Ratchet (Before Executing Scripts)

1. Validate the repo, `<state-root>` config, optional `rules.md`/`rulesFile`, and base via [`gate-check.mjs`](../scripts/gate-check.mjs) / [`run-gates.mjs`](../scripts/run-gates.mjs) before executing candidate commands. Branch/PR checks require a clean HEAD and the target merge-base. Formal Checkpoint-2 verification with Checkpoint-1 per-change gates **requires** both `--change-gates <path>` and `--expected-change-hash <16-hex>` (omit both when no per-change gates apply; note `change_gates_hash` binds raw `change-gates.json` bytes only, not external mutable helper scripts or fixtures); follow [gate rules §§1–2 & §4](../references/gate-rules.md#4-per-change-acceptance-gates---change-gates---expected-change-hash).
2. **Stop before running gates** on unapproved `gate_weakening` (`exit 2`), unapproved `gate_change`, `rules_error` (e.g., untracked/gitignored/colliding `rules.md`), or `--expected-change-hash` mismatch (refresh the expected hash only after explicit human review of updated change gates). Keep detection and approval fields in the receipt.

## Step 2: Run Baseline & Per-Change Gates & Compute Hash

1. Invoke the zero-copy runner directly (`node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo <target>` in-repo, or with `--external` / `--workspace <ext-dir>` externally per [harness/project-config.md §2](../harness/project-config.md#2-zero-copy-runner-execution-local--ci); legacy repositories still carrying root `trust-gates.json` remain supported via automatic read-only fallback until migrated via [`upgrade`](upgrade.md)). Refuse missing config (or a legacy v1 config omitting `gates`) without explicit `--allow-empty-gates` (`overall_status: "failed"`); v2 configs require explicit `gates` (`"gates": []` passes Day-0 verification with `empty_gates: true`).
2. When per-change gates apply, run both baseline `gates[]` and locked `change_gates[]` together in one unified `trust-gates/receipt/v2` receipt (`overall_status: "passed"` requires **both** green; see [gate rules §4](../references/gate-rules.md#4-per-change-acceptance-gates---change-gates---expected-change-hash)).
3. Run gates fresh after the final edit, record `status`, `exit_code`, and `duration_ms` vs budget, treat skipped/`xfailed` checks as fake green, and bind the receipt to the final [tree hash](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2).

## Step 3: Promotion Disposition & Passive `GATE_PROPOSAL`s

1. If verification exposes a deterministic blind spot that L0/L1 would miss, record it strictly as a passive `GATE_PROPOSAL:` item without editing gate config mid-feature.
2. When per-change gates ran, emit **two clear outputs** alongside each other (usable interactively by humans in standalone mode and consumable by upstream callers without rigid schema lock-in):
   - **Execution result / receipt**: the fresh `trust-gates/receipt/v2` covering both `gates` and `change_gates` (plus `working_tree_hash` and `change_gates_hash`).
   - **Promotion Disposition**: classify every per-change check (supporting **promote-all**, **promote-subset**, or **promote-none**; apply any promotion or test-placement conventions from optional project-local `rules.md`/`rulesFile` per [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-scope-precedence--non-overridable-floor), while keeping Steps 1–2 deterministic execution strictly invariant):
     - **`promote:test`** — worth keeping as a tracked automated test/fixture in the repo's test suite (e.g., `tests/`); verify any custom destination from `rules.md` matches the monotonic ratchet's protected test patterns (`TEST_FILE_RE` in `scripts/gate-check.mjs`) if automatic future ratchet protection is expected.
     - **`promote:gate`** — worth promoting to a permanent baseline command/gate (record as `GATE_PROPOSAL:` and land through a dedicated human-authorized [`harden`](harden.md) change).
     - **`retire`** — one-off verification aid that has served its purpose and should be deleted once landed.
   - *Standalone mode*: guide the owner directly on applying promotions and deleting retired scratch files. *Upstream-caller mode*: return both outputs so the caller decides where promoted artifacts persist and when temporary files are cleaned up.
3. Ship to final code review only once configured baseline and applicable per-change gates are green, explicit human authorization covers any `gate_change` or `gate_weakening`, and `trust-gates/receipt/v2` matches the final working tree.
