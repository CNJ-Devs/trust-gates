# Playbook: `verify` — Receipt-Backed Change Verification

Goal: Replace subjective sign-off with deterministic checks and tree-bound receipts.

## Step 1: Pre-Flight & Monotonic Ratchet (Before Executing Scripts)

1. Validate the repo and base, then evaluate the monotonic ratchet and `gate_change` status before executing candidate scripts. Branch/PR checks require a clean HEAD and the target merge-base. Follow [gate rules §§1–2](../references/gate-rules.md).
2. **Stop before running gates** if `gate_weakening.detected` is true or `gate_change.human_approval_required` is true, unless a human explicitly authorized that exact standalone change. Unapproved weakening exits `2`. Keep the detection and approval fields in the receipt.

## Step 2: Run Repo Gates (`L0 <= 5s`, `L1 <= 60s`) & Compute Hash

1. When present, execute a **full verification entrypoint** (`scripts/verify*`, `Makefile verify`, `package.json` `verify`); for zero-footprint external verification without copying files into `<target>`, run `node <trust-gates-skill-dir>/assets/node/run-gates.mjs --repo <target> --workspace <ext-dir>` (adding `--allow-empty-gates` only when no `gates` array is declared; see [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2)); otherwise run configured L0/L1 build/test commands **plus** standalone gate/smoke helpers (`scripts/gate*`, `scripts/check-*`, `scripts/smoke-test*`) — never let a ratchet-only helper (`scripts/gate-check*`) displace build/test commands, and never auto-run arbitrary `scripts/run-*` helpers or bare `Makefile` defaults. Refuse missing config or omitted `gates` without explicit `--allow-empty-gates` (`overall_status: "failed"`); a valid config with explicit `"gates": []` passes Day-0 verification with `empty_gates: true`.
2. Run gates fresh after the final edit, record `status`, `exit_code`, and `duration_ms` vs budget (`over_budget_gates`), treat skipped/`xfailed` checks as fake green, and bind the receipt to the final [tree hash](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2) (honoring configured `receiptPath` overrides and fail-closed hygiene checks defined there).

## Step 3: Passive `GATE_PROPOSAL`s & Bound Receipt

If verification exposes a deterministic blind spot that L0/L1 would miss, record it strictly as a passive `GATE_PROPOSAL:` item without editing gate code mid-feature. Ship only once configured gates are green, explicit human authorization covers any `gate_change` or `gate_weakening`, and `trust-gates/receipt/v2` matches the final working tree.
