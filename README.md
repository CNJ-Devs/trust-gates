# trust-gates

An agent skill for deterministic outcome verification gates in AI coding workflows — keeping existing invariants from regressing, locking tests and CI against silent weakening, and preventing verification bloat.

Inspired by [@poteto](https://x.com/poteto).

## What it does

- **Bootstrap gates** — Set up fast, repo-native L0/L1 verification gates for existing codebases or Day-0 empty/pre-code repos using your project's own tooling (in-repo or zero-footprint external workspace).
- **Verify changes** — Run declared checks with latency budgets, fail closed on skipped-test fake greens, enforce a monotonic ratchet against test/CI/gate weakening, require explicit authorization for intentional gate changes, and emit a working-tree-bound receipt.
- **Harden after failures** — Turn real bugs and regressions into minimal permanent gates proven red-to-green against the target fault.
- **Prune bloat** — Track per-gate latency budgets, fix flaky checks, and run reverse ablation against a fault matrix so slow redundant checks can be removed safely.

Code/PR review orchestration, risk tiering, and recovery governance belong to separate workflows rather than `trust-gates`.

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

## License

[MIT](LICENSE)
