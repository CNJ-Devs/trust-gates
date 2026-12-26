---
name: trust-gates
description: >-
  Self-balancing deterministic engineering gates for AI coding workflows: scaffold
  minimal L0/L1 baseline and monotonic ratchet scripts using repo-native tools,
  define locked per-change deterministic acceptance gates from context before coding,
  verify baseline plus change gates with promotion vs. retirement recommendations
  before code review, fail closed on skipped tests or unapproved gate/test weakening,
  prove permanent gates with red-green fault injection, prune slow or redundant checks
  via fault-matrix ablation, and emit working-tree-bound receipts (in-repo or
  zero-footprint external workspace). Use when setting up repo gates, defining
  feature acceptance criteria, running deterministic verification before commit/PR,
  hardening after a bug, or trimming slow CI.
---

# Trust Gates — Deterministic Outcome Verification

Verify deterministic outcomes rather than micromanaging process: keep existing invariants from regressing, define and verify falsifiable per-change acceptance gates before code review, lock baseline gates against silent weakening, and prevent CI bloat. Semantic/black-box blind evaluation and adversarial code/performance review stay outside `trust-gates`.

## Three Operating Principles

1. **Invariants & Acceptance Criteria First**: Maintain **1-3 core baseline invariants** — **Main Path** (real built artifacts), **Backward Compatibility** (configs/schemas/callers), and **Contract & Safety Boundaries** (ports/auth/secrets/APIs). For non-trivial changes, derive locked per-change deterministic gates from available context in [`define`](playbooks/define.md) before coding (separate from baseline `trust-gates.json`); functional tests evolve with features while baseline gates stay low-frequency and locked during coding.
2. **Monotonic Ratchet & Human-Only Gate Authority**: Evaluate deterministic `git` rules in [references/gate-rules.md](references/gate-rules.md) rather than trusting ad-hoc checks. Every gate modification requires explicit human authorization: AI only proposes (`GATE_PROPOSAL:`) or stops on conflict, `gate_weakening.detected = true` hard-blocks (`exit 2`) for approval, and non-weakening in-repo `gate_change` requires explicit authorization (`--human-approved`).
3. **Bidirectional Anti-Bloat**: Derive post-baseline `harden` gates only from real fault fixtures with red-green proof (initial `bootstrap` confirms core invariants with humans and proves them via temporary faults), and classify per-change checks at [`verify`](playbooks/verify.md) into `promote:test`, `promote:gate`, or `retire` instead of leaving throwaway checks behind. Enforce latency budgets (`L0 <= 5s`, `L1 <= 60s`) and prune bloat via fault-matrix ablation (`prune`).

## Choose Your Mode

Load the matching playbook plus [references/gate-rules.md](references/gate-rules.md):

| Mode | When to Use | Playbook |
| :--- | :--- | :--- |
| **`bootstrap`** | Set up minimal repo-native L0/L1 baseline gates from scratch | [playbooks/bootstrap.md](playbooks/bootstrap.md) |
| **`define`** | Derive and lock per-change deterministic acceptance gates from context before coding (Checkpoint 1) | [playbooks/define.md](playbooks/define.md) |
| **`verify`** | Run baseline L0/L1 gates plus locked per-change gates, emit receipt and promotion recommendations before code review (Checkpoint 2) | [playbooks/verify.md](playbooks/verify.md) |
| **`harden`** | Turn an observed fault into a minimal, proven permanent gate | [playbooks/harden.md](playbooks/harden.md) |
| **`prune`** | Trim CI/gate bloat, SSOT duplication, or flaky checks safely | [playbooks/prune.md](playbooks/prune.md) |

## Non-Negotiable Rules

1. **Fresh tree-bound receipt**: Run configured baseline (and any locked per-change) gates after the final edit and bind the report to `working_tree_hash` (plus `change_gates_hash` when `--change-gates` is used).
2. **Fail closed**: Reject an invalid `<repo>`, explicit `<base>`, invalid/tracked/unignored `--change-gates`, or mismatched `--expected-change-hash` (not bypassed by `--human-approved`). Uncommitted checks default to `HEAD`. Missing config or an omitted `gates` field fails closed without `--allow-empty-gates` (valid configs may declare explicit `"gates": []` for Day-0 empty repos).
3. **Never bypass**: Never use `.skip(`, `.only(`, `@ts-ignore`, `--no-verify`, weakened assertions, swapped commands, or unreviewed edits to locked `change-gates.json` to turn checks green.
