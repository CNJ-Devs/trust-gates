# Deterministic Gate Rules & Monotonic Ratchet Reference

Canonical deterministic rules runnable with native `git` and POSIX tools in any repository.

## 1. Fail-Closed Pre-Flight

Verify `<repo>` and `<base>`: `git -C <repo> rev-parse --is-inside-work-tree` must print literal `true` (not `false` as inside `.git`).
- **Not a worktree** -> **STOP and FAIL**. Uncommitted checks default `<base>` to `HEAD`; branch/PR checks set `<base>` to the target merge-base (`git merge-base <target> HEAD`) and evaluate `<base>..HEAD` on a clean `HEAD` snapshot (clean/commit local edits first so local edits never mask committed deletions).
- **Monorepo scope**: resolve `TOP=$(git -C <repo> rev-parse --show-toplevel)`, run diffs with `--relative`, and prepend `realpath(repo)` relative to `realpath(TOP)` for `git show <base>:<path>`.
- **Validate `<base>`**: verify `<base>^{commit}` via `git -C <repo> rev-parse --verify` (rejecting blobs like `HEAD:README.md`). Allow `base = null` only when `<base>` was omitted and `git -C <repo> rev-list -n 1 --all` exits `0` with empty output (`unborn HEAD`); invalid explicit `<base>` -> **STOP and FAIL**.
- **Anti-fake-green**: configured gate run with `0` gates executed (without explicit diff-only override) -> `overall_status = "failed"`.

## 2. Review Escalation (`review_gate.required = true` if ANY fires)

- **A. `protected_paths:`** — changed/untracked path matching the **union** of built-in defaults and repo `protectedPaths` (defaults stay active):
  - *Tests & Gate Baselines*: `tests/**`, `test/**`, `__tests__/**`, `e2e/**`, `spec/**`, `specs/**`, `*.test.*`, `*.spec.*`, `scripts/verify*`, `scripts/check-*`, `scripts/smoke-test*`, `scripts/gate*`, `scripts/run-*`, `skills/*/scripts/verify*`, `skills/*/scripts/check-*`, `skills/*/scripts/smoke-test*`, `skills/*/scripts/gate*`, `skills/*/scripts/run-*`, `Makefile`, `.github/workflows/**`
  - *Contracts, Skills & Deps*: `schemas/**`, `skills/*/SKILL.md`, `skills/*/playbooks/**`, `skills/*/references/**`, `AGENTS.md`, `CLAUDE.md`, `package.json`, `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `poetry.lock`, `go.sum`, repo gate config (`trust-gates.json` / project verify config)
  - *Infra, Auth & Data*: `Dockerfile*`, `compose*.yml`, `compose*.yaml`, `docker-compose*.yml`, `docker-compose*.yaml`, `Caddyfile*`, `caddy/**`, `*.tf`, `helm/**`, `k8s/**`, `infra/**`, `*.sql`, `migrations/**`, `*migration*`, `*backup*`, `*restore*`, `*auth*`
- **B. `new_files:`**: tracked `A` or untracked regular files (`git -C <repo> -c core.quotepath=false ls-files --others --exclude-standard -z`).
- **C. `anti_bypass_pattern:`**: added lines across `<base>..HEAD` (branch/PR) or across **both** `--cached <base>` and working `diff <base>` (uncommitted; `--cached` + unstaged `diff` on `unborn HEAD`) or untracked text matching `--no-verify`, `danger-full-access`, `.skip(`, `.todo(`, `.only(`, `fit(`, `fdescribe(`, `xit(`, `xtest(`, `xdescribe(`, `t.skip(`, `t.todo(`, `{ ... skip|todo|only: true | "..." }`, `@ts-ignore`, `@ts-nocheck`, `eslint-disable`, `# type: ignore`, `# noqa`, `DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`, `:latest`, `@latest`.
- **D. `blast_radius:`**: more than 5 unique changed or untracked paths, more than 120 changed lines, or any deletion or rename. Repo configuration can override the numeric thresholds. Count added and deleted lines from `--numstat -z`. Use the commit diff in branch mode. In uncommitted mode, take the larger of the staged and working-tree totals, then add each scanned untracked file’s line count once. Scan only non-empty regular files up to 32 MiB, excluding symlinks and files containing NUL bytes. Decode each file as UTF-8, split on `\r?\n`, and count every segment, including the empty segment after a trailing newline.
- **E. `execution_signal:`**: rework/retry loops, timeout, `ENOBUFS`/diff overflow, unresolved blockers.
- **F. `policy_and_ratchet:`**: `always_require_review:` (`alwaysRequireReview: true`), `gate_config_invalid:`, `gate_weakening:` (§3), `gate_change:` (any addition or non-weakening edit to gate scripts, CI, `protectedPaths`, or gate config), or `type_c_change:` (Type C irreversible/high-blast/security-boundary).

## 3. Monotonic Ratchet & Gate Change Authorization

Inspect `<base>..HEAD` in branch/PR mode; in uncommitted mode inspect both working tree (`diff --relative --name-status -M <base>`) and staged index (`--cached`), stopping on **any changed file** with a staged-vs-worktree mismatch (`MM`/`AM`/`MD` in `status --porcelain`) to align state before verification. Flag `gate_weakening.detected = true` if ANY holds:
1. **`D` deleted** test file or critical gate/verify/CI file (§2A *Tests & Gate Baselines*), or **`R` test file** renamed out of test-file path/name patterns (e.g., `*.test.*` -> non-test path).
2. **`T` symlink replacement** on any test, gate script, or gate config (also `lstat` `M` targets).
3. **`M` or `R` test or critical gate/verify/CI file** (§2A *Tests & Gate Baselines*) comparing `<base>:<oldPath>` vs target `<newPath>`: assertion/failure-guard count (`expect(`, `assert(`, `assert.<fn>(`, Python `assert ...`, Rust `assert!(`/`assert_eq!(`/`assert_ne!(`/`assert_matches!(`, `process.exit(`, `sys.exit(`, `exit 1`, `throw `) shrunk, OR skip/todo/focused count (`.skip`, `.todo`, `.only`, `fit`, `fdescribe`, `xit`, `{ skip: true }`, etc.) grew.
4. **Gate/CI weakening or demotion** (vs `<base>`): deleted/invalid JSON/YAML; `alwaysRequireReview` lowered from `true`; removed `protectedPaths`/`antiBypassPatterns` entry; raised/removed `blastRadius` caps; removed/demoted gate or blocking CI check (e.g., to nightly/non-blocking, even when authorized — keep `gate_weakening` recorded independently of approval), raised/removed `budgetMs`, or silently weakened `command`.

On `gate_weakening.detected = true` (including test-only weakening), exit `2` and **STOP immediately** while approval is pending (`human_approved: false`); once that exact standalone change carries explicit human authorization, retain `gate_weakening.detected = true` and `human_approval_required: true`, record `human_approved: true`, and exit `0` so `verify` can emit a passing receipt. Separately, any non-weakening `gate_change` (adding or modifying gate scripts, CI workflows, `protectedPaths`, or gate config — including tightening) sets `review_gate.human_approval_required = true` and requires explicit human authorization in a standalone change (`human_approved: true`).

## 4. Tree-Bound Receipt (`working_tree_hash`, `trust-gates/receipt/v1`)

After the final edit, validate the repo and base as in §1. Hash the following byte stream with SHA-256 and return the first 16 lowercase hexadecimal characters. In the framing below, `\0` is one NUL byte and `\n` is one LF byte. Preserve raw command output, including trailing delimiters. Run the status, diff and file-list commands from `<repo>` with `core.quotepath=false`. A validation, Git or input read failure yields no digest.

**Branch/PR mode** requires a clean HEAD, including submodules. Hash `BRANCH\0<base-commit>\0<head-commit>\0` followed by the bytes of `git diff --relative <base-commit>..HEAD`. Both IDs are resolved commit hashes. The stream ends after the diff.

**Uncommitted mode** uses the following order.

1. Append the resolved base commit ID (or `UNBORN_HEAD` for the unborn case in §1), then `\0`.
2. Append `git status --porcelain -z -uall -- .`, then `\0`. Append `git diff --relative --cached <base-commit>`, then `\0`, then `git diff --relative <base-commit>`. Omit the commit argument in both diffs for an unborn HEAD.
3. Read paths from `git ls-files --others --exclude-standard -z` and sort by raw path bytes. For each, append `\0UNTRACKED\0<path>\0<mode>\0` followed by the raw payload. Use `L` and the raw link target returned by `readlink` for symlinks. For regular files use `X` when the process has execute access or `F` otherwise, followed by the file contents. Reject other entry types.
4. Append `\0SUBMODULES\0` even when no submodules are initialized. In Git’s quiet recursive `submodule foreach` order, append `SUB <displaypath>\n` and the consecutive raw outputs of `git status --porcelain -uall .`, `git diff --cached`, and `git diff` from each submodule, using its Git settings.

Receipt fields: `overall_status` (`"passed"`/`"failed"`), `working_tree_hash`, `gates` (`status`, `duration_ms`, `budget_ms`, `within_budget`), `over_budget_gates`/`prune_recommended`, `review_gate` (`required`, `human_approval_required`, `human_approved`, `reasons`), `gate_weakening` (`detected`, `human_approval_required`, `human_approved`, `violations`), and passive `gate_proposals` (`GATE_PROPOSAL: ...`).

**Receipt output configuration (`receiptPath`)**: Defaults to `null` (stdout-only). Resolve in ascending precedence: built-in default (`null`) < user global config (`$XDG_CONFIG_HOME/trust-gates/config.json`, default `~/.config/trust-gates/config.json`) < tracked project config (`trust-gates.json` or `--config <path>`) < gitignored project local override (derived alongside `--config`, e.g., `trust-gates.local.json`) < env `TRUST_GATES_RECEIPT_PATH` < CLI `--receipt <path>`. Omitted keys inherit from the lower tier; explicit `null` clears back to stdout-only; empty/whitespace strings or directory paths fail closed. Global and local override files accept **only** non-policy keys (`version`, `receiptPath`) — any policy or unknown key, symlink, invalid version, or corrupted JSON fails closed (only missing optional files skip cleanly). Configured paths enforce symlink protection and, when inside a Git repository, must be non-`.git/`, non-directory, untracked, and ignored via `.gitignore` (or `.git/info/exclude`) so persisted receipts never trigger `new_files:` or alter `working_tree_hash`.
