# Playbook: `prune` — Reverse Gate Ablation & Anti-Bloat Hygiene

Goal: Keep gates fast, minimal, and trustworthy; maximize faults caught per unit of wait time and code complexity.

## When to Trigger

Trigger when `over_budget_gates` / `prune_recommended` fires, any check flakes, combined local L0 + L1 time exceeds target budgets (default `L0 <= 5s`, `L1 <= 60s`, or explicit project overrides declared in optional `rules.md`/`rulesFile` per [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-scope-precedence--non-overridable-floor)), or gate configs/rules show structural bloat or duplicated rules drifting across files.

## Step 1: Fix or Quarantine Flaky Gates

Diagnose root causes immediately (shared ports, races, wall-clock `sleep`, external network calls, stale caches). Modifying gate config/scripts to fix determinism requires explicit human authorization (`gate_change`). Demoting a blocking check also requires authorization and records `gate_weakening.detected = true` even after approval. See [gate rules §2, item 4](../references/gate-rules.md#2-monotonic-ratchet--gate-change-authorization).

## Step 2: Fault-Matrix Ablation & Structural Slimming

Never prune just because green code passes without a gate — test candidates against **5–10 representative fault fixtures** (past regressions, broken contracts/ports, synthetic bypasses) measuring `duration_ms`, `unique_faults_caught` (faults caught *only* by that gate, not other faster gates), and `false_positive_rate` (spurious failures across recent runs):
- **`unique_faults_caught == 0` and slow**: Delete or demote (already caught faster elsewhere).
- **`unique_faults_caught > 0` and slow**: Shift left into a fast L0 static/contract check.
- **High `unique_faults_caught`, fast, zero flake**: Keep and protect.
- **Structural bloat / duplication**: Consolidate repeated rules into one canonical source (SSOT) and ablate dead internal branches or speculative corner-case checks whose removal leaves every fault-matrix case returning its expected failure behavior.

## Step 3: Parity Proof & Human-Approved Commit

Re-run the full Fault Matrix — asserting exact expected exit codes (e.g., `exit 2`) and `gate_weakening`/approval fields per fault fixture, a clean valid-change green fixture, and behavioral checks for doc/rule slimming — to confirm 0% regression. Present the **Fault Matrix + Time/Size-Saved Table** for explicit human authorization and land pruning in a standalone commit.
