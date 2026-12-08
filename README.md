# trust-gates

An agent skill for setting up, verifying, hardening, and pruning engineering gates in any repository.

Inspired by [@poteto](https://x.com/poteto).

## What it does

- **Bootstrap gates** — Define 3–5 core invariants (main path, backward compatibility, security boundaries, rollback) and scaffold fast, repo-native verification and diff-gate scripts using your project's own tooling.
- **Verify changes** — Run repo gates, check deterministic `git diff` triggers (protected paths, new files, skip/bypass patterns, blast radius), enforce a monotonic ratchet so tests and budgets cannot be quietly weakened, and emit a working-tree-bound receipt.
- **Harden after failures** — Turn real bugs and regressions into the lowest-layer gate possible and verify each new check catches the fault before committing.
- **Prune bloat** — Track per-gate latency budgets, quarantine flaky checks, and run reverse ablation against a fault matrix so slow redundant checks can be removed safely.
- **Check rollback readiness** — Classify changes by reversibility (stateless, stateful expand-and-contract, or irreversible) before merging.

## Install

```sh
npx skills add CNJ-Devs/trust-gates
```

Or in Claude Code:

```text
/plugin marketplace add CNJ-Devs/trust-gates
/plugin install trust-gates@cnj-devs-trust-gates
```

## Usage

Ask your agent directly:

- *"Set up trust-gates for this repo around our core invariants."*
- *"Verify my uncommitted changes with trust-gates before I commit."*
- *"Turn this bug into a permanent gate and prove it fails without the fix."*
- *"Our checks are getting slow — audit and prune redundant gates with trust-gates."*
- *"Check rollback readiness for this migration."*

## Structure

```text
skills/trust-gates/
├── SKILL.md
├── playbooks/
│   ├── bootstrap.md
│   ├── verify.md
│   ├── harden.md
│   ├── prune.md
│   └── rollback.md
├── references/
│   └── gate-rules.md
└── assets/
    └── node/        # Optional starter scripts (when Node >= 20 is available)
```

## License

[MIT](LICENSE)
