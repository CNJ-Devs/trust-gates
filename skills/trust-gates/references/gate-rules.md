# Deterministic Gate Rules & Monotonic Ratchet Reference

Run these deterministic checks with native `git` and POSIX tools in **any** repository (Node, Python, Go, Rust, Docker, SQL) — no custom runner required.

---

## 1. Fail-Closed Pre-Flight (Never Pass Invalid Inputs)

Before inspecting diffs or running gates, verify the target directory `<repo>` and `<base>` ref (default `HEAD`):

```sh
git -C <repo> rev-parse --is-inside-work-tree
```

- **Not a directory or not a Git worktree** → **STOP and FAIL**. Never treat a non-Git folder as clean.
- **Resolve monorepo scope safely**:
  - `TOP=$(git -C <repo> rev-parse --show-toplevel)`
  - Run all diff commands from `<repo>` using **`--relative`** so paths are scoped cleanly when `<repo>` is a monorepo subdirectory.
  - When calling `git show <base>:<path>`, prepend the subdirectory prefix (`realpath(repo)` relative to `realpath(TOP)`).
- **Validate `<base>`**:
  - If `git -C <repo> rev-parse --verify <base>` fails:
    - Only allow `base = null` if `<base>` is `HEAD` AND the repo truly has zero commits (`unborn HEAD`: `git -C <repo> rev-list -n 1 --all` is empty).
    - If an explicit `<base>` branch/tag/SHA does not exist → **STOP and FAIL**.
- **Anti-fake-green rule**: If the repo defines a gate config / verification command list and **0 gates ran** (missing config or empty list without an explicit diff-only override), `overall_status` MUST be `"failed"`, never `"passed"`.

---

## 2. Deterministic Review Escalation Triggers (`review_gate`)

Set `review_gate.required = true` if **any** of these 5 objective triggers fires (default strict; never downgrade by gut feeling):

### A. Protected Paths (`protected_paths:`)
Any changed/untracked file matches built-in high-risk surfaces or repo-configured `protectedPaths`:
- **Tests & Gate Baselines**: `tests/**`, `test/**`, `__tests__/**`, `e2e/**`, `spec/**`, `specs/**`, `*.test.*`, `*.spec.*`, `scripts/verify*`, `scripts/check-*`, `scripts/smoke-test*`, `scripts/gate*`, `scripts/run-*`, `.github/workflows/**`
- **Contracts, Skills & Dependencies**: `schemas/**`, `skills/*/SKILL.md`, `skills/*/playbooks/**`, `skills/*/references/**`, `AGENTS.md`, `CLAUDE.md`, `package.json`, lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `poetry.lock`, `go.sum`), repo gate config (`trust-gates.json` / project verify config)
- **Infra, Auth & Stateful Data**: `Dockerfile*`, `compose*.yml`, `compose*.yaml`, `docker-compose*.yml`, `docker-compose*.yaml`, `Caddyfile*`, `caddy/**`, `*.tf`, `helm/**`, `k8s/**`, `infra/**`, `*.sql`, `migrations/**`, `*migration*`, `*backup*`, `*restore*`, `*auth*`

### B. New Files (`new_files:`)
Any newly added tracked (`A`) or untracked regular file (`git -C <repo> ls-files --others --exclude-standard -z` with `-c core.quotepath=false`) — forces passive review of whether the new file creates a new risk surface that should be added to protected gates.

### C. Anti-Bypass & Floating-Tag Diff Patterns (`anti_bypass_pattern:`)
Scan added lines (`git -C <repo> diff --relative -U0 <base>` plus untracked text files) for any attempt to silence checks or introduce non-reproducible infra:
- Test/lint suppressions: `--no-verify`, `danger-full-access`, `.skip(`, `.todo(`, `.only(`, `fit(`, `fdescribe(`, `xit(`, `xtest(`, `xdescribe(`, `t.skip(`, `t.todo(`, `{ ... skip: true }` / `{ ... todo: true }` / `{ ... only: true }`, `@ts-ignore`, `@ts-nocheck`, `eslint-disable`, `# type: ignore`, `# noqa`
- Destructive / floating tags: `DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`, `:latest`, `@latest`

### D. Blast Radius (`blast_radius:`)
- Changed + untracked file count `> 5` (or repo threshold)
- Total added + deleted lines (`git -C <repo> diff --relative --numstat -z <base>`) `> 120` (or repo threshold)
- Any deleted (`D`) or renamed (`R`) file

### E. Execution Signals (`execution_signal:`)
- Task required rework/retry loops, timed out, hit `ENOBUFS`/diff overflow, or left unresolved blockers.

---

## 3. Monotonic Ratchet (`gate_weakening` -> Hard Human Stop)

Inspect `git -C <repo> -c core.quotepath=false diff --relative --name-status -M <base>`:

**Flag `gate_weakening.detected = true` if ANY of the following holds:**

1. **Deleted (`D`)** test file or critical CI/verify/gate script.
2. **Typechanged to Symlink (`T`)** on any test file, gate script, or gate config (e.g., replacing a test with a symlink to `/dev/null`). Check `lstat` on modified targets too.
3. **Modified (`M`) or Renamed (`R`)** test file or critical gate/verify script where comparing `<base>:<oldPath>` vs working `<newPath>`:
   - Assertion count **shrunk** (`expect(`, `assert(`, `assert.<fn>(`, Python `assert ...`, Rust `assert!(`/`assert_eq!(`/`assert_ne!(`/`assert_matches!(`)
   - Skipped/todo/focused test count **grew** (`.skip`, `.todo`, `.only`, `fit`, `fdescribe`, `xit`, `{ skip: true }`, etc.)
4. **Gate Config Weakening** (vs `<base>`):
   - Gate config deleted or invalid JSON/YAML
   - `alwaysRequireReview` lowered from `true`
   - Any `protectedPaths` or `antiBypassPatterns` entry removed
   - `blastRadius.maxFiles` or `maxChangedLines` increased or removed
   - Any gate entry removed, its `budgetMs` raised/removed, or its `command` silently altered (e.g., swapped to `true` or `echo ok`)

When `gate_weakening.detected = true`: **STOP immediately.** Any Agent (author or reviewer) is forbidden from self-approving; require **explicit human sign-off** in a standalone change.

---

## 4. Tree-Bound Receipt (`working_tree_hash`)

A passing receipt is valid **only** after the final edit and must bind `<base>`, `git status --porcelain`, `git diff`, **and untracked file contents** (portable across Linux/macOS):

```sh
(
  cd <repo> && {
    git rev-parse --verify HEAD 2>/dev/null || echo "NO_HEAD"
    git status --porcelain .
    git diff --relative HEAD 2>/dev/null || true
    git ls-files --others --exclude-standard -z | xargs -0 -I{} sh -c 'echo "=== {} ==="; cat "{}" 2>/dev/null || true'
  } | shasum -a 256 | cut -c1-16
)
```

Include in every final verification report:
- `overall_status`: `"passed"` or `"failed"`
- `working_tree_hash`: 16-char digest above
- `gates`: each gate's `status`, `duration_ms`, `budget_ms`, `within_budget`
- `over_budget_gates` / `prune_recommended`
- `review_gate`: `{ required, human_approval_required, reasons }`
- `gate_weakening`: `{ detected, human_approval_required, violations }`
- `gate_proposals`: passive `GATE_PROPOSAL: ...` gaps discovered during review
