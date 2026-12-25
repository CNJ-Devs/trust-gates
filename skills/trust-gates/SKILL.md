---
name: trust-gates
description: >-
  Self-balancing deterministic engineering gates for AI coding workflows: scaffold
  minimal L0/L1 verification and monotonic ratchet scripts using repo-native tools,
  fail closed on skipped tests or unapproved gate/test weakening, prove new gates
  with red-green fault injection, prune slow or redundant checks via fault-matrix
  ablation, and emit working-tree-bound receipts (in-repo or zero-footprint external
  workspace). Use when setting up repo gates, running deterministic verification
  before commit/PR, hardening after a bug, or trimming slow CI.
---

# Trust Gates — Deterministic Outcome Verification

Verify deterministic outcomes rather than micromanaging process: keep existing invariants from regressing, lock gates against silent weakening, and prevent CI bloat.

## Three Operating Principles

1. **Invariants First**: Before coding, name **1-3 key invariants** — **Main Path** (real built artifacts), **Backward Compatibility** (configs/schemas/callers), and **Contract & Safety Boundaries** (ports/auth/secrets/APIs). Functional tests evolve with features, while gates stay low-frequency and locked during coding.
2. **Monotonic Ratchet & Human-Only Gate Authority**: Evaluate deterministic `git` rules in [references/gate-rules.md](references/gate-rules.md) rather than trusting ad-hoc checks. Every gate modification requires explicit human authorization: AI only proposes (`GATE_PROPOSAL:`) or stops on conflict, `gate_weakening.detected = true` hard-blocks (`exit 2`) for approval, and non-weakening in-repo `gate_change` requires explicit authorization (`--human-approved`).
3. **Bidirectional Anti-Bloat**: Derive post-baseline `harden` gates only from real fault fixtures with red-green proof (initial `bootstrap` confirms core invariants with humans and proves them via temporary faults). Enforce latency budgets (`L0 <= 5s`, `L1 <= 60s`) and prune bloat via fault-matrix ablation (`prune`).

## Choose Your Mode

Load the matching playbook plus [references/gate-rules.md](references/gate-rules.md):

| Mode | When to Use | Playbook |
| :--- | :--- | :--- |
| **`bootstrap`** | Set up minimal repo-native L0/L1 gates from scratch | [playbooks/bootstrap.md](playbooks/bootstrap.md) |
| **`verify`** | Run deterministic L0/L1 gates and ratchet checks before commit, merge, or PR | [playbooks/verify.md](playbooks/verify.md) |
| **`harden`** | Turn an observed fault into a minimal, proven permanent gate | [playbooks/harden.md](playbooks/harden.md) |
| **`prune`** | Trim CI/gate bloat, SSOT duplication, or flaky checks safely | [playbooks/prune.md](playbooks/prune.md) |

## Non-Negotiable Rules

1. **Fresh tree-bound receipt**: Run configured gates after the final edit and bind the report to `working_tree_hash`.
2. **Fail closed**: Reject an invalid `<repo>` or explicit `<base>`. Uncommitted checks default to `HEAD`. Missing config or an omitted `gates` field fails closed without `--allow-empty-gates` (valid configs may declare explicit `"gates": []` for Day-0 empty repos).
3. **Never bypass**: Never use `.skip(`, `.only(`, `@ts-ignore`, `--no-verify`, weakened assertions, or swapped commands to turn checks green.
