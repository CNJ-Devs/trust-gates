---
name: trust-gates
description: >-
  Self-balancing engineering gates for AI coding workflows: scaffold minimal L0/L1/L2
  verification and diff-gate scripts using repo-native tools, prevent self-grading
  bias via deterministic git diff triggers, block silent test/gate weakening via a
  monotonic ratchet, prove new gates with red-green fault injection, prune bloat via
  fault-matrix ablation, and tie changes to Type A/B/C rollback readiness. Use when
  setting up repo gates, verifying diffs before commit/PR, hardening after a bug,
  trimming slow CI, or auditing risky infra/data migrations.
---

# Trust Gates — Self-Balancing Engineering Verification

Push judgment into deterministic checks, keep gates locked during implementation, and prevent CI bloat.

## Four Operating Principles

1. **Invariants & Pre-Implementation Alignment**: Before coding, name **1-3 key invariants** — **Main Path** (real built artifacts), **Backward Compatibility** (configs/schemas/callers), **Security & Contract Boundaries** (ports/auth/secrets/APIs), and **Reversibility** (Type A/B/C). While confirming acceptance criteria, pre-check whether the change or feature removal conflicts with existing gates or adds a redline; get human approval and lock any baseline update separately before coding.
2. **Deterministic Escalation & Human-Only Authority**: Run the objective `git` rules in [references/gate-rules.md](references/gate-rules.md) rather than eyeballing risk, and run required L2 review in a clean read-only pass (fresh subagent/model or cold pass reading only diff, receipt, and contracts). Functional tests evolve with features, while gates stay low-frequency and locked during coding: every gate change requires explicit human authorization; AI only proposes (`GATE_PROPOSAL:`) or stops `blocked` on conflict, and `gate_weakening.detected = true` hard-blocks for human approval.
3. **Bidirectional Anti-Bloat**: Derive post-baseline `harden` gates only from real fault fixtures with red-green proof (initial `bootstrap` confirms core invariants with humans and proves them via temporary faults). Enforce latency budgets (`L0 <= 5s`, `L1 <= 60s`) and prune bloat via fault-matrix ablation (`prune`).
4. **Reversibility-Tied Rollback**: Classify changes before merging (`Type A` stateless, `Type B` expand-and-contract stateful, `Type C` irreversible/high-blast/security-boundary); pin exact versions and test restore paths.

## Choose Your Mode

Load the matching playbook plus [references/gate-rules.md](references/gate-rules.md):

| Mode | When to Use | Playbook |
| :--- | :--- | :--- |
| **`bootstrap`** | Set up minimal repo-native L0/L1/L2 gates from scratch | [playbooks/bootstrap.md](playbooks/bootstrap.md) |
| **`verify`** | Verify uncommitted/branch diffs before commit, merge, or PR | [playbooks/verify.md](playbooks/verify.md) |
| **`harden`** | Turn an observed fault into a minimal, proven permanent gate | [playbooks/harden.md](playbooks/harden.md) |
| **`prune`** | Trim CI/rule bloat, SSOT duplication, or flaky checks safely | [playbooks/prune.md](playbooks/prune.md) |
| **`rollback`** | Audit infra upgrades, migrations, or security/port changes | [playbooks/rollback.md](playbooks/rollback.md) |

## Non-Negotiable Rules

1. **Fresh tree-bound receipt**: Run configured gates after the final edit and bind the report to `working_tree_hash`.
2. **Fail closed**: Reject an invalid `<repo>` or explicit `<base>`. Uncommitted checks default to `HEAD`. A 0-gate run requires an explicit diff-only override.
3. **Never bypass**: Never use `.skip(`, `.only(`, `@ts-ignore`, `--no-verify`, weakened assertions, or swapped commands to turn checks green.
