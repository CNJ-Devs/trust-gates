# trust-gates

An agent skill for deterministic outcome verification gates in AI coding workflows — keeping existing invariants from regressing, verifying per-change acceptance gates, locking tests and CI against silent weakening, validating optional project-local authoring rules, and preventing verification bloat, with zero copied runner scripts inside adopting repositories.

Inspired by [@poteto](https://x.com/poteto).

## What it does

- **Bootstrap, upgrade, and repair** — Manage a self-contained `.trust-gates/` state root (in-repo) or a symmetrical zero-footprint external workspace (`~/.config/trust-gates/projects/...` or `--workspace`), inspect setup health (`inspect-setup`), and migrate legacy `trust-gates.json` setups cleanly without copying runner scripts into target repositories.
- **Define change gates** — Derive and hash-lock falsifiable per-change deterministic acceptance gates from available context before coding, kept isolated from baseline regression gates and guided by optional project-local `rules.md` / `rulesFile`.
- **Verify changes** — Run declared baseline and optional per-change gates with latency budgets, fail closed on skipped-test fake greens, invalid `rules.md` paths/collisions, or tampered change gates, enforce a monotonic ratchet against test/CI/config weakening, require explicit authorization for intentional gate changes, emit a working-tree-bound receipt, and recommend which per-change checks to promote or retire before code review.
- **Harden after failures or promoted checks** — Turn observed bugs, regressions, or promoted invariants into minimal permanent gates proven red-to-green against the target fault or invariant.
- **Prune bloat** — Track per-gate latency budgets, fix flaky checks, and run reverse ablation against a fault matrix so slow redundant checks can be removed safely.

Semantic blind evaluation, code/PR review orchestration, risk tiering, and recovery governance belong to separate workflows rather than `trust-gates`.

## Install

```sh
npx skills add CNJ-Devs/trust-gates
```

Or in Claude Code:

```text
/plugin marketplace add CNJ-Devs/trust-gates
```

```text
/plugin install trust-gates@cnj-devs-trust-gates
```

## Usage

Ask your agent directly:

- *"Set up trust-gates for this repo around our core invariants."*
- *"Upgrade or migrate this repo's trust-gates setup to `.trust-gates/`."*
- *"Define per-change acceptance gates for this feature before I start coding."*
- *"Verify my uncommitted changes with trust-gates before I commit."*
- *"Turn this bug into a permanent gate and prove it fails without the fix."*
- *"Our checks are getting slow — audit and prune redundant gates with trust-gates."*

## License

[MIT](LICENSE)
