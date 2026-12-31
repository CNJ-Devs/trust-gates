# AGENTS.md

This repository is the canonical home of the **`trust-gates`** Agent Skill and its zero-dependency Node >= 20 runner scripts (`skills/trust-gates/scripts/`).

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## White-Box Alignment & Review (`truth-lines`)

This repository enables [Truth Lines](https://github.com/CNJ-Devs/truth-lines) as its companion white-box alignment and independent review skill ([`.ofidd/config.json`](.ofidd/config.json)). Use `truth-lines` for proportionate pre-code design/logic alignment and post-green independent white-box code/config/doc review (install via `npx skills add CNJ-Devs/truth-lines` if not installed locally).

## Repository Invariants

1. **Portable Zero-Copy Skill Package**: `skills/trust-gates/` is the self-contained skill package (zero third-party runtime dependencies, never depending on this repository's `.ofidd/` governance files). Runner scripts stay in `skills/trust-gates/scripts/` rather than being copied into adopting repositories' `scripts/`.
2. **Single-Owner 5-Layer DAG**:
   - `skills/trust-gates/assets/templates/` owns JSON Schemas and `trust-gates.gitignore` (zero outgoing relative links).
   - `skills/trust-gates/scripts/` owns zero-dependency deterministic helpers and exact built-in regex tables (never duplicated into docs).
   - `skills/trust-gates/references/` owns pure verification/ratchet methodology and non-overridable authoring boundaries (linking only to `references/` or `assets/templates/`).
   - `skills/trust-gates/harness/` owns state-root, external mode, zero-copy runner, lifecycle, and `rulesFile` plumbing (linking only to `harness/`, `references/`, or `assets/templates/`).
   - `skills/trust-gates/playbooks/` owns thin mode workflows that may hand off between sibling mode playbooks and link downward to `harness/`, `references/`, `assets/templates/`, and `scripts/` (never upward to `SKILL.md`, and never duplicating `harness/` or `references/` rules).
3. **High-Level `README.md`**: Keep `README.md` concise and focused on purpose, boundaries, and usage without mirroring internal script or file inventories.
4. **Self-Hosting from Source**: Verify changes directly via [`.github/workflows/verify.yml`](.github/workflows/verify.yml) and invoke live `skills/trust-gates/scripts/` directly rather than duplicating a `.trust-gates/` config into this repository unless explicitly adopting its latest contract.

## Verification Checks

Before opening or updating a PR—and after any subsequent edits before merge—run all checks defined in [`.github/workflows/verify.yml`](.github/workflows/verify.yml) on final `HEAD`:
- `node --test tests/trust-gates.test.mjs`
- The JSON Schema (AJV-2020), JS syntax, JSON parse, and Markdown link/anchor/DAG hygiene checks from `.github/workflows/verify.yml`
