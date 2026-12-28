# Playbook: `verify` — Receipt-Backed Change Verification (Checkpoint 2)

Goal: Replace subjective sign-off with deterministic checks and tree-bound receipts before final code review — running baseline regression gates plus any locked per-change gates from [`define`](define.md), then recommending what to promote vs. retire.

## Step 1: Pre-Flight & Monotonic Ratchet (Before Executing Scripts)

1. Validate the repo and base, then evaluate the monotonic ratchet and `gate_change` status before executing candidate scripts. Branch/PR checks require a clean HEAD and the target merge-base. When per-change gates were locked at Checkpoint 1, pass `--change-gates <path>` and `--expected-change-hash <16-hex>` (omit both when no per-change gates apply); follow [gate rules §§1–2 & §4](../references/gate-rules.md#4-per-change-acceptance-gates---change-gates---expected-change-hash).
2. **Stop before running gates** on unapproved `gate_weakening` (`exit 2`), unapproved `gate_change`, or `--expected-change-hash` mismatch (refresh the expected hash only after explicit human review of updated change gates). Keep detection and approval fields in the receipt.

## Step 2: Run Baseline & Per-Change Gates & Compute Hash

1. When present, execute a **full verification entrypoint** (`scripts/verify*`, `Makefile verify`, `package.json` `verify`); for zero-footprint external verification without copying files into `<target>`, run `node <trust-gates-skill-dir>/assets/node/run-gates.mjs --repo <target> --workspace <ext-dir>` (adding `--allow-empty-gates` only when no `gates` array is declared; see [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2)); otherwise run configured L0/L1 build/test commands **plus** standalone gate/smoke helpers (`scripts/gate*`, `scripts/check-*`, `scripts/smoke-test*`) — never let a ratchet-only helper (`scripts/gate-check*`) displace build/test commands, and never auto-run arbitrary `scripts/run-*` helpers or bare `Makefile` defaults. Refuse missing config or omitted `gates` without explicit `--allow-empty-gates` (`overall_status: "failed"`); a valid config with explicit `"gates": []` passes Day-0 verification with `empty_gates: true`.
2. When per-change gates apply, run both baseline `gates[]` and locked `change_gates[]` together in one unified `trust-gates/receipt/v2` receipt (`overall_status: "passed"` requires **both** green; see [gate rules §4](../references/gate-rules.md#4-per-change-acceptance-gates---change-gates---expected-change-hash)).
3. Run gates fresh after the final edit, record `status`, `exit_code`, and `duration_ms` vs budget, treat skipped/`xfailed` checks as fake green, and bind the receipt to the final [tree hash](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2) (following `receiptPath` and hygiene rules in [gate rules §§3–4](../references/gate-rules.md)).

## Step 3: Promotion Disposition & Passive `GATE_PROPOSAL`s

1. If verification exposes a deterministic blind spot that L0/L1 would miss, record it strictly as a passive `GATE_PROPOSAL:` item without editing gate code mid-feature.
2. When per-change gates ran, emit **two clear outputs** alongside each other (usable interactively by humans in standalone mode and consumable by upstream callers without rigid schema lock-in):
   - **Execution result / receipt**: the fresh `trust-gates/receipt/v2` covering both `gates` and `change_gates` (plus `working_tree_hash` and `change_gates_hash`).
   - **Promotion Disposition**: classify every per-change check (supporting **promote-all**, **promote-subset**, or **promote-none**; apply any promotion or test-placement conventions from optional project-local `rules.md` per [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-optional), while keeping Steps 1–2 deterministic execution strictly invariant):
     - **`promote:test`** — worth keeping as a tracked automated test/fixture in the repo's test suite (e.g., `tests/`); verify any custom destination from `rules.md` matches the monotonic ratchet's protected test patterns (`TEST_FILE_RE` in `gate-check.mjs`) if automatic future ratchet protection is expected.
     - **`promote:gate`** — worth promoting to a permanent baseline command/gate (record as `GATE_PROPOSAL:` and land through a dedicated human-authorized [`harden`](harden.md) change).
     - **`retire`** — one-off verification aid that has served its purpose and should be deleted once landed.
   - *Standalone mode*: guide the owner directly on applying promotions and deleting retired scratch files. *Upstream-caller mode*: return both outputs so the caller decides where promoted artifacts persist and when temporary files are cleaned up.
3. Ship to final code review only once configured baseline and applicable per-change gates are green, explicit human authorization covers any `gate_change` or `gate_weakening`, and `trust-gates/receipt/v2` matches the final working tree.
