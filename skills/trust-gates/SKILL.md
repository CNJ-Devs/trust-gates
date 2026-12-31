---
name: trust-gates
description: >-
  Deterministic outcome gates for AI coding workflows: bootstrap zero-copy
  .trust-gates/ or external workspaces, inspect/upgrade/repair setup, define
  hash-locked per-change acceptance criteria before coding, verify baseline plus
  change gates with tree-bound receipts and promote/retire guidance, enforce
  monotonic ratchets and deterministic rulesFile/rules.md checks, harden proven
  permanent gates, and prune bloat. Use when setting up, upgrading, or repairing
  trust-gates, defining feature acceptance checks, verifying changes, hardening
  after failures, or trimming slow CI.
---

# Trust Gates — Deterministic Outcome Verification

Verify deterministic outcomes rather than micromanaging process: keep existing invariants from regressing, define and verify falsifiable per-change acceptance gates before code review, lock tests/configs/CI against silent weakening, validate optional project-local authoring rules deterministically, and prevent CI bloat — with **zero copied runner scripts** inside adopting repositories. Semantic/black-box blind evaluation and adversarial white-box code review stay outside `trust-gates`.

## Three Operating Principles

1. **Invariants & Acceptance Criteria First**: Maintain **3–5 core baseline invariants** — **Main Path** (real built artifacts), **Backward Compatibility** (configs/schemas/callers), and **Contract & Safety Boundaries** (ports/auth/secrets/APIs). For non-trivial changes, derive hash-locked per-change deterministic gates from available context in [`define`](playbooks/define.md) before coding (isolated from baseline `config.json`).
2. **Monotonic Ratchet & Human-Only Gate Authority**: Evaluate deterministic `git` rules via `scripts/gate-check.mjs` and [references/gate-rules.md](references/gate-rules.md) rather than trusting ad-hoc checks. AI only proposes (`GATE_PROPOSAL:`) or stops on conflict: baseline/gate weakening (`gate_weakening.detected = true`, `exit 2`) and **in-repo** gate changes (`gate_change`, blocking `run-gates.mjs` with `exit 1`) require explicit human authorization (`--human-approved`). Non-weakening **external** config additions do not trip a runtime `gate_change` block, though permanent baseline policy and external `baseline.json` re-locking remain human-owned. `--human-approved` is a caller attestation rather than authenticated human consent — pass it only after explicit human approval.
3. **Zero-Copy State Root & Bidirectional Anti-Bloat**: Keep all repository configuration cleanly inside `.trust-gates/` (or a symmetrical zero-footprint external workspace per [harness/project-config.md](harness/project-config.md)) while keeping runner scripts exclusively in `skills/trust-gates/scripts/`. Land permanent `harden` gates only from concrete observed failures or promoted `verify` invariants with red-green proof, enforce latency budgets (`L0 <= 5s`, `L1 <= 60s` unless explicitly overridden in `rules.md`), and prune bloat via fault-matrix ablation (`prune`).

## Choose Your Mode

Load the matching playbook plus [references/gate-rules.md](references/gate-rules.md) and [harness/project-config.md](harness/project-config.md) (and any optional project-local `rules.md` / `rulesFile` discovered per [harness/project-config.md §5](harness/project-config.md#5-deterministic-project-local-authoring-rules-rulesfile--rulesmd)):

| Mode | When to Use | Playbook |
| :--- | :--- | :--- |
| **`bootstrap`** | Initialize `.trust-gates/` or a zero-footprint external workspace (existing codebase or Day-0 repo) | [playbooks/bootstrap.md](playbooks/bootstrap.md) |
| **`upgrade`** | Upgrade recorded `ref` atomically or migrate legacy root `trust-gates.json` / copied scripts into `.trust-gates/` | [playbooks/upgrade.md](playbooks/upgrade.md) |
| **`repair`** | Restore broken `.trust-gates/` config, `.gitignore`, external workspace safety, or invalid `rulesFile` | [playbooks/repair.md](playbooks/repair.md) |
| **`define`** | Derive and hash-lock per-change deterministic acceptance gates from context before coding (Checkpoint 1) | [playbooks/define.md](playbooks/define.md) |
| **`verify`** | Run baseline L0/L1 gates plus locked per-change gates, emit tree-bound receipt and promotion disposition (Checkpoint 2) | [playbooks/verify.md](playbooks/verify.md) |
| **`harden`** | Turn an observed fault or promoted invariant into a minimal, proven permanent gate | [playbooks/harden.md](playbooks/harden.md) |
| **`prune`** | Trim CI/gate bloat, SSOT duplication, or flaky checks safely | [playbooks/prune.md](playbooks/prune.md) |

## Non-Negotiable Rules

1. **Fresh tree-bound receipt**: Run configured baseline (and any locked per-change) gates after the final edit via `scripts/run-gates.mjs` and bind the receipt to `working_tree_hash` (plus `change_gates_hash` when `--change-gates` is used).
2. **Fail closed**: Enforce every pre-flight, config, path-isolation, `rulesFile`/collision, anti-fake-green, and hash-lock check in [references/gate-rules.md](references/gate-rules.md) and [harness/project-config.md](harness/project-config.md) — never bypass missing config, dual-config conflicts, invalid `rulesFile`, or mismatched `--expected-change-hash`.
3. **Never bypass**: Never delete or silently replace external `baseline.json` (or legacy `trust-gates.baseline.json`) without explicit owner authorization, and never use `.skip(`, `.only(`, `@ts-ignore`, `--no-verify`, weakened assertions, swapped commands, unreviewed edits to locked `change-gates.json`, or project-local `rules.md` overrides to turn checks green or waive execution/authorization invariants. Built-in runner heuristics cover standard test directories/`*.test.*`/`*.spec.*` files, common assertion/skip patterns, and GitHub/GitLab CI profiles; prohibitions outside them (`@ts-ignore`, `--no-verify`, uncovered language idioms) are agent-required policy while native configured gates remain authoritative ([references/gate-rules.md §2](references/gate-rules.md#2-monotonic-ratchet--gate-change-authorization)).
