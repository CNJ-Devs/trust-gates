# Playbook: `verify` — Receipt-Backed Change Verification (Checkpoint 2)

Goal: Replace subjective sign-off with deterministic checks and tree-bound receipts before final code review — running baseline regression gates plus any locked per-change gates from [`define`](define.md), then recommending what to promote vs. retire.

*(Semantic/black-box blind evaluation and adversarial code/performance review remain separate stages outside `trust-gates` — code review runs after deterministic acceptance passes.)*

## Step 1: Pre-Flight & Monotonic Ratchet (Before Executing Scripts)

1. Validate the repo and base, then evaluate the monotonic ratchet and `gate_change` status before executing candidate scripts. Branch/PR checks require a clean HEAD and the target merge-base. When per-change gates were defined at Checkpoint 1, pass `--change-gates <path> --expected-change-hash <16-hex>` (or omit both when no per-change gates apply). Follow [gate rules §§1–2 & §4](../references/gate-rules.md).
2. **Stop before running gates** if `gate_weakening.detected` is true or `gate_change.human_approval_required` is true, unless a human explicitly authorized that exact standalone change. Unapproved weakening exits `2`. Keep the detection and approval fields in the receipt.
3. **Stop before running gates** if `--expected-change-hash` does not match the current `change-gates.json` (fails closed, `exit 1`, not bypassed by `--human-approved`). Refresh the expected hash only after explicit human review of the updated per-change gates.

## Step 2: Run Baseline & Per-Change Gates & Compute Hash

1. When present, execute a **full verification entrypoint** (`scripts/verify*`, `Makefile verify`, `package.json` `verify`); for zero-footprint external verification without copying files into `<target>`, run `node <trust-gates-skill-dir>/assets/node/run-gates.mjs --repo <target> --workspace <ext-dir>` (adding `--allow-empty-gates` only when no `gates` array is declared; see [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2)); otherwise run configured L0/L1 build/test commands **plus** standalone gate/smoke helpers (`scripts/gate*`, `scripts/check-*`, `scripts/smoke-test*`) — never let a ratchet-only helper (`scripts/gate-check*`) displace build/test commands, and never auto-run arbitrary `scripts/run-*` helpers or bare `Makefile` defaults. Refuse missing config or omitted `gates` without explicit `--allow-empty-gates` (`overall_status: "failed"`); a valid config with explicit `"gates": []` passes Day-0 verification with `empty_gates: true`.
2. When per-change gates were locked at Checkpoint 1, append `--change-gates <path> --expected-change-hash <16-hex>` to run both baseline `gates[]` and `change_gates[]` in one unified `trust-gates/receipt/v2` receipt (`overall_status: "passed"` requires **both** baseline and change gates green). Passing `--change-gates` never bypasses missing baseline config or unapproved baseline weakening.
3. Run gates fresh after the final edit, record `status`, `exit_code`, and `duration_ms` vs budget (`over_budget_gates` stays scoped to baseline gates), treat skipped/`xfailed` checks as fake green across both baseline and change gates, and bind the receipt to the final [tree hash](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2) (honoring configured `receiptPath` overrides and fail-closed hygiene checks defined there).

## Step 3: Promotion Disposition & Passive `GATE_PROPOSAL`s

1. If verification exposes a deterministic blind spot that L0/L1 would miss, record it strictly as a passive `GATE_PROPOSAL:` item without editing gate code mid-feature.
2. When per-change gates ran, emit **two clear outputs** alongside each other (usable interactively by humans in standalone mode and consumable by upstream callers without rigid schema lock-in):
   - **Execution result / receipt**: the fresh `trust-gates/receipt/v2` covering both `gates` and `change_gates` (plus `working_tree_hash` and `change_gates_hash`).
   - **Promotion Disposition**: classify every per-change check (supporting **promote-all**, **promote-subset**, or **promote-none**):
     - **`promote:test`** — worth keeping as a tracked automated test/fixture in the repo's test suite (e.g., `tests/`), where future runs automatically protect it under the monotonic ratchet.
     - **`promote:gate`** — worth promoting to a permanent baseline command/gate (record as `GATE_PROPOSAL:` and land through a dedicated human-authorized [`harden`](harden.md) change; when adding or promoting baseline gates in external `--workspace` mode, remind the owner to explicitly re-lock `trust-gates.baseline.json`).
     - **`retire`** — one-off verification aid that has served its purpose and should be deleted once landed.
   - *Standalone mode*: guide the owner directly on applying promotions and deleting retired scratch files. *Upstream-caller mode*: return both outputs so the caller decides where promoted artifacts persist and when temporary files are cleaned up.
3. Ship to final code review only once configured baseline and applicable per-change gates are green, explicit human authorization covers any `gate_change` or `gate_weakening`, and `trust-gates/receipt/v2` matches the final working tree.
