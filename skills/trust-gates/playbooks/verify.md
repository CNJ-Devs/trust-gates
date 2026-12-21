# Playbook: `verify` — Receipt-Backed Change Verification

Goal: Replace subjective sign-off with deterministic checks, tree-bound receipts, and falsifiable independent review.

## Step 1: Pre-Flight, Rollback Risk, Diff Triggers & Ratchet (Before Executing Scripts)

1. Validate the repo and base, then evaluate the diff triggers and ratchet before executing candidate scripts. Branch/PR checks require a clean HEAD and the target merge-base. Follow [gate rules §§1–3](../references/gate-rules.md).
2. **Stop before running gates** if `gate_weakening.detected` is true or the diff contains a `gate_change`, unless a human explicitly authorized that exact standalone change. Unapproved weakening exits `2`. Keep the detection and approval fields in the receipt. Classify rollback risk before choosing L2. Type C requires highest-tier L2 and human sign-off. See the [rollback playbook](rollback.md).

## Step 2: Run Repo Gates (`L0 <= 5s`, `L1 <= 60s`) & Compute Hash

1. When present, execute a **full verification entrypoint** (`scripts/verify*`, `Makefile verify`, `package.json` `verify`); for zero-footprint external verification without copying files into `<target>`, run `node <trust-gates-skill-dir>/assets/node/run-gates.mjs --repo <target> --workspace <ext-dir>` (adding `--allow-empty-gates` only for diff/test-ratchet-only runs; see [gate rules §4](../references/gate-rules.md#4-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv1)); otherwise run configured L0/L1 build/test commands **plus** standalone gate/smoke helpers (`scripts/gate*`, `scripts/check-*`, `scripts/smoke-test*`) — never let a diff-only helper (`scripts/gate-check*`) displace build/test commands, and never auto-run arbitrary `scripts/run-*` helpers or bare `Makefile` defaults. Refuse 0-gate runs without explicit diff-only override (`overall_status: "failed"`).
2. Run gates fresh after the final edit, record `status`, `exit_code`, and `duration_ms` vs budget (`over_budget_gates`), treat skipped/`xfailed` checks as fake green, and bind the receipt to the final [tree hash](../references/gate-rules.md#4-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv1) (honoring configured `receiptPath` overrides and fail-closed hygiene checks defined there).

## Step 3: Independent L2 Review & Convergence (`review_gate.required = true`)

Run a clean read-only review (fresh subagent/different model with only goal, diff, receipt, and contracts — or explicit cold read-only pass) checking main path, backward compatibility, Type A/B/C rollback readiness, and weakened assertions. Apply falsifiable convergence criteria:
- **Objective Blocking Gate**: Trigger rework **only** when a finding both (a) violates an explicit contract/acceptance criterion or provides a concrete reproduction/failing test, **and** (b) sits within the system's realistic threat model. Style preferences and unsubstantiated hypotheses stay in report/backlog prose only.
- **Scoped Re-Review**: Round 1 reviews the full diff and touched contracts (pre-existing defects in untouched files go to report/backlog unless this change exposes or worsens them). Round 2+ focuses on verifying prior Blocking fixes and checking regressions; reviewers may still report a newly spotted concrete, in-contract Blocking bug, but must not reopen speculative brainstorming.

## Step 4: Passive `GATE_PROPOSAL`s & Bound Receipt

On every L2 pass (especially `new_files:` or rework), ask whether the change exposed a new surface or failure mode L0/L1 would miss, and record blind spots strictly as passive `GATE_PROPOSAL:` items without editing gate code mid-feature. Ship only once acceptance criteria pass, locked gates are green, explicit human authorization covers any gate/weakening or Type C change, and 0 Blocking findings remain, emitting `trust-gates/receipt/v1`.
