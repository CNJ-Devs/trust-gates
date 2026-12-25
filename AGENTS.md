# AGENTS.md

This repository is the home of the **`trust-gates`** Agent Skill and its optional zero-dependency Node starter pack (`skills/trust-gates/assets/node/`).

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## Repository Invariants

1. **Portable Distributed Package**: `skills/trust-gates/` is the self-contained skill package installed into downstream repositories (zero third-party runtime dependencies, never depending on this repository's `.ofidd/` governance files).
2. **Single-Owner Rule Specs**: Keep built-in glob/regex tables once in `skills/trust-gates/assets/node/` rather than duplicating them into `skills/trust-gates/references/gate-rules.md`.
3. **High-Level `README.md`**: Keep `README.md` concise and focused on purpose, boundaries, and usage without mirroring internal script or file inventories.
4. **Self-Hosting from Source**: This repository is the canonical source of `trust-gates`; do not copy `skills/trust-gates/assets/node/` starter scripts or scaffold a duplicate `scripts/verify.mjs` / `trust-gates.json` copy into this repository unless explicitly adopting its latest contract. Verify changes directly via `.github/workflows/verify.yml` (and invoke live `skills/trust-gates/assets/node/` directly when needed).

## Verification Checks

Before opening or updating a PR—and after any subsequent edits before merge—run all checks defined in [`.github/workflows/verify.yml`](.github/workflows/verify.yml) on final `HEAD`:
- `node --test tests/trust-gates.test.mjs`
- The JS syntax, JSON parse, and Markdown link/anchor hygiene check from `.github/workflows/verify.yml`
