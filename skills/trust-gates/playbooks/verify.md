# Playbook: `verify` — Receipt-Backed Change Verification

Goal: Replace subjective sign-off with deterministic checks, tree-bound receipts, and falsifiable independent review. See [../references/gate-rules.md](../references/gate-rules.md) for canonical rules.

## Step 1: Pre-Flight, Rollback Risk, Diff Triggers & Ratchet (Before Executing Scripts)

1. Run [../references/gate-rules.md](../references/gate-rules.md) §§1–3 first (`--is-inside-work-tree` literal `true`, `<base>` = `HEAD` for uncommitted checks or `git merge-base <target> HEAD` comparing `<base>..HEAD` on a clean `HEAD` snapshot for branch/PR checks, monorepo `--relative`) and classify rollback risk ([rollback.md](rollback.md)) before running candidate scripts or deciding L2.
2. Whenever `gate_weakening.detected` is `true` or a non-weakening `gate_change` is present, **STOP immediately** before executing candidate worktree scripts unless that exact standalone change already carries explicit human authorization (`human_approved: true`) — when already authorized, preserve `gate_weakening.detected` / `human_approval_required` for audit and continue to Step 2 so `gate-check` exits `0` for a passing receipt. Any **Type C** change also escalates to highest-tier L2 and requires human sign-off.

## Step 2: Run Repo Gates (`L0 <= 5s`, `L1 <= 60s`) & Compute Hash

1. When present, execute a **full verification entrypoint** (`scripts/verify*`, `Makefile verify`, `package.json` `verify`); otherwise run configured L0/L1 build/test commands **plus** standalone gate/smoke helpers (`scripts/gate*`, `scripts/check-*`, `scripts/smoke-test*`) — never let a diff-only helper (`scripts/gate-check*`) displace build/test commands, and never auto-run arbitrary `scripts/run-*` helpers or bare `Makefile` defaults. Refuse 0-gate runs without explicit diff-only override (`overall_status: "failed"`).
2. Run gates fresh after the final edit, record `status`, `exit_code`, and `duration_ms` vs budget (`over_budget_gates`), treat skipped/`xfailed` checks as fake green, and compute `working_tree_hash` (§4).

## Step 3: Independent L2 Review & Convergence (`review_gate.required = true`)

Run a clean read-only review (fresh subagent/different model with only goal, diff, receipt, and contracts — or explicit cold read-only pass) checking main path, backward compatibility, Type A/B/C rollback readiness, and weakened assertions. Apply falsifiable convergence criteria:
- **Objective Blocking Gate**: Trigger rework **only** when a finding both (a) violates an explicit contract/acceptance criterion or provides a concrete reproduction/failing test, **and** (b) sits within the system's realistic threat model. Style preferences and unsubstantiated hypotheses stay in report/backlog prose only.
- **Scoped Re-Review**: Round 1 reviews the full diff and touched contracts (pre-existing defects in untouched files go to report/backlog unless this change exposes or worsens them). Round 2+ focuses on verifying prior Blocking fixes and checking regressions; reviewers may still report a newly spotted concrete, in-contract Blocking bug, but must not reopen speculative brainstorming.

## Step 4: Passive `GATE_PROPOSAL`s & Bound Receipt

On every L2 pass (especially `new_files:` or rework), ask whether the change exposed a new surface or failure mode L0/L1 would miss, and record blind spots strictly as passive `GATE_PROPOSAL:` items without editing gate code mid-feature. Ship only once acceptance criteria pass, locked gates are green, explicit human authorization covers any gate/weakening or Type C change, and 0 Blocking findings remain, emitting `trust-gates/receipt/v1`.
