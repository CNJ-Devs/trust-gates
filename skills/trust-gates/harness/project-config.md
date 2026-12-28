Owns: Unified active state-root model (.trust-gates/ in-repo vs. external <external-dir>/), mode precedence and automatic dormancy, zero-copy runner execution (local skill and pinned-ref CI), setup lifecycle states, version upgrades and legacy layout migration, and deterministic rulesFile/rules.md discovery and path-safety mechanics.
Excludes: Monotonic ratchet invariants, receipt/tree-hash specification, per-change gate contract, and authoring-rule non-overridable methodology floor (see ../references/gate-rules.md), and exact JSON Schema field syntax (see ../assets/templates/trust-gates.schema.json, ../assets/templates/trust-gates.local.schema.json, ../assets/templates/trust-gates.external.schema.json, and ../assets/templates/change-gates.schema.json).
Recheck when: Changing state-root paths, external directory precedence, lifecycle states, legacy migration rules, zero-copy CI invocation, or rulesFile discovery and collision mechanics.

# Project Config, Zero-Copy Runner & Setup Lifecycle

Field types, key allowlists, and path syntax are owned by [`trust-gates.schema.json`](../assets/templates/trust-gates.schema.json), [`trust-gates.local.schema.json`](../assets/templates/trust-gates.local.schema.json), [`trust-gates.external.schema.json`](../assets/templates/trust-gates.external.schema.json), and [`change-gates.schema.json`](../assets/templates/change-gates.schema.json).

## 1. Unified State Root (`<state-root>`) & Mode Precedence

Both storage modes operate over one logical **active state root (`<state-root>`)** with identical semantics and zero copied runner scripts inside adopting repositories:

- **In-repo mode (default)**: `<state-root>` = `<repo>/.trust-gates/`
  - Tracked persistent files: `.trust-gates/config.json` (`version: 2`, immutable `ref`, `gates`, optional `$schema`, `receiptPath`, `rulesFile`), `.trust-gates/.gitignore` (from [`trust-gates.gitignore`](../assets/templates/trust-gates.gitignore), ignoring `*.local.*` and `runtime/` without editing root `.gitignore`), and optional `.trust-gates/rules.md` (or a tracked `rulesFile`).
  - Gitignored ephemeral/local files: optional `.trust-gates/config.local.json` (non-policy `receiptPath` override only) and `.trust-gates/runtime/` (per-run `receipt.json`, `change-gates.json`, and disposable helper scripts — never pre-created empty).
- **External zero-footprint mode**: `<state-root>` = `<external-dir>/`, enforcing **0 files** inside `<target>` and `.git/` (including linked-worktree gitdirs and enclosing parent repos):
  - Directory precedence: explicit `--workspace <dir>` / `--external-dir <dir>` (supporting `~/`) **>** `TRUST_GATES_HOME` **>** `$XDG_CONFIG_HOME/trust-gates` **>** `~/.config/trust-gates`, mapped to `<externalRoot>/projects/<repo-key>/` where `<repo-key>` is a collision-safe slug + SHA-256 prefix of canonical `repoId` (matching OFIDD normalization across SSH/HTTPS/self-hosted remotes and `local:<primary-worktree-path>`).
  - Persistent layer at `<external-dir>/`: `config.json` (`version: 2`, immutable `ref`, canonical `repoId`, `gates`, optional `receiptPath`, `rulesFile`), optional `config.local.json`, optional `rules.md`, and locked `baseline.json` (atomically seeded `O_CREAT | O_EXCL | O_NOFOLLOW` on first valid non-weakening run; never silently overwritten).
  - Ephemeral layer: `<external-dir>/runtime/` for primary checkouts, or `<external-dir>/worktrees/<worktree-key>/runtime/` for linked Git worktrees. A relative `receiptPath` or `--change-gates` path starting with `runtime/` resolves inside the active checkout's ephemeral root (automatically isolating linked worktrees), whereas other relative paths resolve against `<external-dir>/`.
- **Dynamic mode precedence & automatic dormancy**:
  - In `inspect-setup.mjs`, built-in in-repo setup (`.trust-gates/config.json`, non-empty `.trust-gates/` setup markers, or legacy `trust-gates.json` / scripts) wins over external mode unless `--external` / `--workspace` / `--external-dir` is explicitly requested; any matching external binding stays dormant untouched and wakes up automatically if tracked setup is absent. Execution scripts (`gate-check.mjs` and `run-gates.mjs`) default to in-repo mode and require explicit `--external` / `--workspace` / `--external-dir` to run in external mode.
  - Never allow dual configs (`.trust-gates/config.json` alongside legacy `trust-gates.json`, or `<external-dir>/config.json` alongside `<external-dir>/trust-gates.json`) — fail closed with `dual_config_conflict`.
- **External containment & path safety**: External directories, configs, baselines, rules files, receipts, and change-gate files must be regular non-symlink paths (no leaf or ancestor symlinks; resolving only macOS `/tmp`, `/var`, `/etc` aliases where applicable) residing strictly outside `<target>`, `.git/`, linked-worktree gitdirs, enclosing parent repos, and volatile temp directories (for persistent external workspaces).

## 2. Zero-Copy Runner Execution (Local & CI)

Runner scripts live exclusively in `skills/trust-gates/scripts/` (`inspect-setup.mjs`, `gate-check.mjs`, `run-gates.mjs`) and are exposed as zero-dependency `bin` entrypoints (`trust-gates-inspect`, `trust-gates-check`, `trust-gates-run`) — never copy `gate-check.mjs` or `run-gates.mjs` into an adopting repository's `scripts/` directory:

- **Local runs**: Execute `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo .` (and `--external` / `--workspace <dir>` in external mode).
- **CI runs**: Either execute the repository's native verification commands directly in CI, or invoke `trust-gates` at the exact immutable `ref` pinned in `.trust-gates/config.json` (e.g., checking out `CNJ-Devs/trust-gates` at `<ref>` in CI or running `npx --yes --package=github:CNJ-Devs/trust-gates#<ref> -- trust-gates-run --repo .`).

## 3. Setup Lifecycle (`inspect-setup.mjs`)

Inspect setup read-only before mutating (`node <trust-gates-skill-dir>/scripts/inspect-setup.mjs --repo . [--target-ref <ref>] [--in-repo | --external] [--workspace <dir>] [--remote <name>]`). States in priority order:

1. **`blocked`** *(external mode)* — Sandbox denied reading the external workspace; fail closed (never classify as `uninitialized`).
2. **`broken`** — Dual config conflict, invalid/symlink/corrupt `config.json`, legacy `trust-gates.json`, `config.local.json`, legacy `trust-gates.local.json`, or `baseline.json`, orphan local override or v2 `baseline.json` without config, missing/unsafe/incomplete `.trust-gates/.gitignore`, root `.gitignore` ignoring persistent `.trust-gates/` files, force-tracked `.trust-gates/*.local.*` or `.trust-gates/runtime/` files, colliding/unsafe `receiptPath`, invalid/untracked/gitignored/colliding `rulesFile`/`rules.md`, unsafe external dir, or `repoId` mismatch. Fix via `repair` before running standalone upgrades. *(Pre-commit fresh `.trust-gates/config.json` + `.trust-gates/.gitignore` written during `bootstrap` are allowed while unignored and not yet committed.)*
3. **`legacy`** — Intact legacy root `trust-gates.json` (or copied legacy `scripts/gate-check.mjs` / `scripts/run-gates.mjs`, or intact external `trust-gates.json` / `trust-gates.baseline.json`) exists without v2 `config.json`. Existing pinned scripts continue running untouched; migrate cleanly via `upgrade`.
4. **`uninitialized`** — No in-repo or legacy setup in the active mode; run `bootstrap`.
5. **`outdated`** — Intact v2 setup whose recorded `ref` differs from `--target-ref`; update atomically via `upgrade`.
6. **`up-to-date`** — Intact v2 setup matching `--target-ref` (or intact when `--target-ref` is omitted).

## 4. Legacy Compatibility & Cross-Path Migration

- **Read-only legacy support**: When v2 `config.json` is absent, `gate-check.mjs` and `run-gates.mjs` automatically fall back to legacy in-repo `trust-gates.json` (`version: 1`) or external `trust-gates.json` + `trust-gates.baseline.json` so existing repositories do not break before migration.
- **Cross-path monotonic ratchet continuity**: During an in-repo migration from `<base>:trust-gates.json` to `HEAD:.trust-gates/config.json`, `gate-check.mjs` compares the historical `<base>:trust-gates.json` `gates[]` against current `.trust-gates/config.json` `gates[]` (catching dropped gates, command swaps, relaxed `budgetMs`, or newly enabled `allowSkipped` as `gate_weakening`). Removing previously tracked legacy `scripts/gate-check.mjs` / `scripts/run-gates.mjs` requires explicit human authorization (`--human-approved`) in the standalone migration change.
- **External baseline continuity**: When both `baseline.json` and legacy `trust-gates.baseline.json` exist in an external directory, both baselines are enforced so renaming `trust-gates.json` to `config.json` cannot bypass a locked legacy baseline.

## 5. Deterministic Project-Local Authoring Rules (`rulesFile` / `rules.md`)

- **Discovery**: When `rulesFile` is declared in `<state-root>/config.json`, load only that path (disabling default auto-discovery; missing target fails closed). Otherwise auto-discover `<state-root>/rules.md` (`.trust-gates/rules.md` in-repo; `<external-dir>/rules.md` only in external mode — never reading `<target>/.trust-gates/rules.md`), skipping cleanly if absent.
- **In-repo integrity**: `rulesFile` / `.trust-gates/rules.md` must be a regular readable UTF-8 file inside `<repo>` with no leaf or ancestor symlinks, never inside Git metadata, **Git-tracked**, and **not matched by `.gitignore`** (including force-tracked files). A present-but-untracked or gitignored `.trust-gates/rules.md` fails closed (`broken` / `rules_error`).
- **External integrity**: `rulesFile` / `<external-dir>/rules.md` must be a regular readable UTF-8 file strictly inside `<external-dir>/` outside `runtime/` and `worktrees/`, with no leaf or ancestor symlinks and zero `<target>`/`.git/` containment overlap.
- **Collision safety & supplemental docs (both modes)**: Before reading or writing, scripts deterministically reject any canonical collision between `rules.md`/`rulesFile` and: active `config.json`/`trust-gates.json`/`--config`, derived local override, `baseline.json`/`trust-gates.baseline.json`, `--base-config`, `.trust-gates/.gitignore` (in-repo), effective `receiptPath`, or `--change-gates`. Zero-dependency scripts validate only the root `rulesFile`/`rules.md` (no Markdown link parsing); if `rules.md`/`rulesFile` references supplemental local Markdown documents via relative links, the reading agent follows them semantically under the same integrity boundaries (tracked and unignored in-repo; strictly inside `<external-dir>/` outside `runtime/` and `worktrees/` externally; non-colliding; subject to the non-overridable execution floor).
- **Non-destructive setup**: `bootstrap`, `upgrade`, and `repair` never create, overwrite, or delete user-authored `rules.md`/`rulesFile` (or any supplemental docs it references), and preserve valid `rulesFile` settings.
