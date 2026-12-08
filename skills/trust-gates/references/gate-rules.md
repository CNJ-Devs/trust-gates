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
  - *Tests & Gate Baselines*: `tests/**`, `test/**`, `__tests__/**`, `e2e/**`, `spec/**`, `specs/**`, `*.test.*`, `*.spec.*`, `scripts/verify*`, `scripts/check-*`, `scripts/smoke-test*`, `scripts/gate*`, `scripts/run-*`, `Makefile`, `.github/workflows/**`
  - *Contracts, Skills & Deps*: `schemas/**`, `skills/*/SKILL.md`, `skills/*/playbooks/**`, `skills/*/references/**`, `AGENTS.md`, `CLAUDE.md`, `package.json`, `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `poetry.lock`, `go.sum`, repo gate config (`trust-gates.json` / project verify config)
  - *Infra, Auth & Data*: `Dockerfile*`, `compose*.yml`, `compose*.yaml`, `docker-compose*.yml`, `docker-compose*.yaml`, `Caddyfile*`, `caddy/**`, `*.tf`, `helm/**`, `k8s/**`, `infra/**`, `*.sql`, `migrations/**`, `*migration*`, `*backup*`, `*restore*`, `*auth*`
- **B. `new_files:`**: tracked `A` or untracked regular files (`git -C <repo> -c core.quotepath=false ls-files --others --exclude-standard -z`).
- **C. `anti_bypass_pattern:`**: added lines across `<base>..HEAD` (branch/PR) or across **both** `--cached <base>` and working `diff <base>` (uncommitted; `--cached` + unstaged `diff` on `unborn HEAD`) or untracked text matching `--no-verify`, `danger-full-access`, `.skip(`, `.todo(`, `.only(`, `fit(`, `fdescribe(`, `xit(`, `xtest(`, `xdescribe(`, `t.skip(`, `t.todo(`, `{ ... skip|todo|only: true }`, `@ts-ignore`, `@ts-nocheck`, `eslint-disable`, `# type: ignore`, `# noqa`, `DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`, `:latest`, `@latest`.
- **D. `blast_radius:`**: unique changed+untracked files `> 5`, added+deleted lines (`--numstat -z`) `> 120` on `<base>..HEAD` (branch/PR) or on **either** staged (`--cached`) or working-tree diff independently (never sum both snapshots), or any `D`/`R` file (or repo thresholds).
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

Compute after the final edit (in branch/PR mode, run on the clean `HEAD` snapshot; aborts non-zero with no digest if explicit `BASE` is invalid or any command/read fails):
```sh
( set -eu; cd <repo>; TMP=$(mktemp) || exit 1; UNT=$(mktemp) || { rm -f "$TMP"; exit 1; }; SYM=$(mktemp) || { rm -f "$TMP" "$UNT"; exit 1; }; trap 'rm -f "$TMP" "$UNT" "$SYM"' EXIT
  if [ -n "${BASE+x}" ]; then REF=$(git rev-parse --verify --quiet "${BASE}^{commit}" 2>/dev/null) || { echo "Invalid base: $BASE" >&2; exit 1; }
    { printf '%s\n' "$REF" && git status --porcelain . && git diff --relative --cached "$REF" && git diff --relative "$REF"; } >"$TMP" || exit 1
  elif REF=$(git rev-parse --verify --quiet "HEAD^{commit}" 2>/dev/null); then
    { printf '%s\n' "$REF" && git status --porcelain . && git diff --relative --cached "$REF" && git diff --relative "$REF"; } >"$TMP" || exit 1
  elif REV=$(git rev-list -n 1 --all 2>/dev/null) && [ -z "$REV" ]; then
    { echo "UNBORN_HEAD" && git status --porcelain . && git diff --relative --cached && git diff --relative; } >"$TMP" || exit 1
  else echo "Invalid HEAD" >&2; exit 1; fi
  git ls-files --others --exclude-standard -z >"$UNT" || exit 1
  xargs -0 sh -c 'tmp=$1 sym=$2; shift 2; for f in "$@"; do if [ -L "./$f" ]; then m=L; readlink -n "./$f" >"$sym" || exit 1; h=$(shasum -a 256 <"$sym") || exit 1; else m=$([ -x "./$f" ] && echo X || echo F); h=$(shasum -a 256 -- "./$f") || exit 1; fi; printf "FILE %s %s %s\n" "$m" "${h%% *}" "$f" >>"$tmp" || exit 1; done' _ "$TMP" "$SYM" <"$UNT" || exit 1
  git submodule --quiet foreach --recursive 'printf "SUB %s\n" "$displaypath" && git status --porcelain . && git diff --cached && git diff' >>"$TMP" || exit 1
  h=$(shasum -a 256 <"$TMP") || exit 1; printf '%.16s\n' "${h%% *}" )
```
Receipt fields: `overall_status` (`"passed"`/`"failed"`), `working_tree_hash`, `gates` (`status`, `duration_ms`, `budget_ms`, `within_budget`), `over_budget_gates`/`prune_recommended`, `review_gate` (`required`, `human_approval_required`, `human_approved`, `reasons`), `gate_weakening` (`detected`, `human_approval_required`, `human_approved`, `violations`), and passive `gate_proposals` (`GATE_PROPOSAL: ...`).
