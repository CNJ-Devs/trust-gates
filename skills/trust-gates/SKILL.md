---
name: trust-gates
description: >-
  Self-balancing engineering gates for AI coding workflows: scaffold minimal L0/L1/L2
  verification and diff-gate scripts using the repo's native tools, prevent self-grading
  bias via deterministic git diff triggers, block silent test/gate weakening via a
  monotonic ratchet, prove new gates with red-green fault injection, prune slow bloat
  via reverse fault ablation, and tie changes to Type A/B/C rollback readiness. Use when
  setting up repo gates, verifying diffs before commit/PR, hardening after a bug,
  trimming slow CI, or auditing risky infra/data migrations.
---

# Trust Gates — Self-Balancing Engineering Verification

Push judgment into deterministic checks, and keep your gates from rotting or bloating into slow CI theater.

`trust-gates` guides `bootstrap` to scaffold repo-owned deterministic gate and ratchet scripts using each project's own tooling, and enforces receipt-backed verification, hardening, pruning, and rollback checks.

## Four Operating Principles

1. **Invariants First (Protect Behavior, Not Implementation Trivia)**
   Before writing code or gates, name the **1-3 invariants** that hurt most if broken:
   - **Main Path**: core end-to-end flow against real built artifacts (not mocked assumptions).
   - **Legacy / Backward Compatibility**: prior configs, schemas, state, and callers still pass.
   - **Security & Contract Boundaries**: ports, auth, secrets, public APIs, external schemas.
   - **Reversibility**: every change declares its Type A / B / C rollback strategy up front.

2. **Deterministic Escalation + Monotonic Ratchet (Zero Self-Grading Bias)**
   Never eyeball *"looks small, skip review."* Run the deterministic `git` checks in [references/gate-rules.md](references/gate-rules.md):
   - **Objective triggers** (protected paths, new files, anti-bypass patterns, blast radius, or rework loops) decide whether independent L2 review is required.
   - **Monotonic Ratchet**: AI agents may propose or tighten gates, never weaken them. Deleted/symlinked (`T`) tests or gate scripts, renamed (`R`) or modified (`M`) files with shrunk assertions, new `.skip`/`.only` flags, or weakened gate commands/thresholds set `gate_weakening = true` and **block for human-only approval**.
   - **Role Separation**: Verify fresh built artifacts; conduct L2 review in a clean read-only pass (a fresh subagent/different model if available, or an explicit cold read-only pass inspecting only `git diff`, receipt, and contracts).

3. **Bidirectional Anti-Bloat (Fault Injection + Latency Budgets + Reverse Ablation)**
   - **Prove every new gate fails red**: Never trust a green check you never saw catch its target fault. Inject the fault once, confirm red, restore green.
   - **Prune bloat scientifically**: Enforce latency budgets (`L0 < 5s`, `L1 < 60s`). Never remove a gate just because *green* code passes without it — evaluate slow or noisy gates against a **fault matrix** so humans can merge, shift left, or delete zero-value checks.

4. **Reversibility-Tied Rollback (Cover the Remaining 5% Unknowns)**
   - **Type A (Stateless / Code)**: Pin exact lockfiles and image tags (ban `:latest` / `@latest`); atomic commits.
   - **Type B (Stateful / Schema / Config)**: Expand-and-Contract compatibility + pre-change snapshot.
   - **Type C (Irreversible / High-Blast)**: Highest gate tier, dry-run, pre-flight backup/compensation, and explicit human approval.

## Choose Your Mode

Identify the user's goal and load **only** the matching playbook (plus [references/gate-rules.md](references/gate-rules.md) when evaluating diffs or ratchets):

| Mode | When to Use | Playbook |
| :--- | :--- | :--- |
| **`bootstrap`** | Setting up minimal L0/L1/L2 gates for a repo from scratch | [playbooks/bootstrap.md](playbooks/bootstrap.md) |
| **`verify`** | Verifying uncommitted/branch changes before commit, merge, or PR | [playbooks/verify.md](playbooks/verify.md) |
| **`harden`** | Turning a real bug, outage, or review catch into a permanent gate | [playbooks/harden.md](playbooks/harden.md) |
| **`prune`** | Trimming slow CI bloat or quarantining flaky checks safely | [playbooks/prune.md](playbooks/prune.md) |
| **`rollback`** | Evaluating infra upgrades, DB migrations, or high-blast releases | [playbooks/rollback.md](playbooks/rollback.md) |

## Non-Negotiable Rules

1. **No completion claim without a fresh tree-bound receipt**: run all configured gates after the *last* edit and bind the report to the current `working_tree_hash`.
2. **Never fail open**: an invalid `--repo`, missing `--base` branch, or 0-gate run is a **failure**, never a pass.
3. **Never bypass to turn green**: never use `.skip(`, `.only(`, `@ts-ignore`, `--no-verify`, relaxed assertions, or swapped gate commands to silence failures.
