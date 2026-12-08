# Playbook: `bootstrap` — Establish Minimal Native Gates

Goal: Give any repo fast, trustworthy, repo-native gates without bloat.

## Step 1: Classify Repo & Confirm Core Invariants

Inspect layout, tooling, and runtime surfaces read-only. Name **3-5 non-negotiable invariants** (main happy path against built artifacts, backward compatibility, security/network/port boundaries, reversibility) and **confirm the invariants and protected paths with the human owner** before locking them into repo gates.

## Step 2: Pick a Lean Stack Profile (`L0 <= 5s`, `L1 <= 60s`)

| Stack | L0 Fast Static (`<= 5s`, every edit) | L1 Real-Artifact Check (`<= 60s`, on change) | Key Protected Paths |
| :--- | :--- | :--- | :--- |
| **Web / Fullstack** | Typecheck + lint + route/env contract + bundle check | Build + SSR/API smoke against test DB | `package.json`, lockfiles, auth/payment routes, DB schema, CI |
| **Backend API** | Compile/typecheck + OpenAPI/proto + forbidden-pattern scan | Boot server + core endpoints + legacy payload | Auth middleware, migrations, contracts, `.env.example` |
| **CLI / Library** | Compile/check + help/export + bin permissions | Run built binary on temp workspace + compat fixture | Entrypoints, exports, manifests/lockfiles, fixtures |
| **Infra / Docker** | Syntax + `compose config` topology/tag/port check | Ephemeral boot + auth/health + backup/restore drill preserving identity | `compose*.yml`, `Dockerfile*`, `Caddyfile*`, `*backup*`, `*restore*`, `*contract*.md` |
| **Data / Pipelines** | SQL/schema lint + idempotency + ban unguarded destructive ops | Temp-DB migration from old snapshot + old-data read | `*.sql`, `migrations/**`, ETL schemas, backfill scripts |

## Step 3: Scaffold Repo-Owned Gate Scripts

When Node (`>= 20`) is available, **ask the user** whether to adopt the optional starter pack in [../assets/node/](../assets/node/) (copying [gate-check.mjs](../assets/node/gate-check.mjs) and [run-gates.mjs](../assets/node/run-gates.mjs) into `scripts/`, plus [trust-gates.example.json](../assets/node/trust-gates.example.json) as `trust-gates.json` tailored to repo L0/L1 commands) or generate repo-native scripts (Python `.py`, Bash, Go, or `Makefile verify`), plus CI wiring if applicable; document project protected paths (merged cleanly on top of built-in defaults in [../references/gate-rules.md](../references/gate-rules.md) §2A) and thresholds in repo config or `AGENTS.md`:

1. **`scripts/gate-check.*`**: Encode [../references/gate-rules.md](../references/gate-rules.md) §§1-4 directly (fail-closed pre-flight, monorepo `--relative`, `review_gate`, `gate_weakening` monotonic ratchet exiting `2` while approval is pending and `0` with `human_approved: true` on an explicitly human-approved standalone change, and `working_tree_hash`).
2. **`scripts/verify.*`**: Chain minimal L0/L1 gates + `gate-check`, fail on 0-gate or skipped-test fake greens, track `duration_ms` vs `budget_ms`, and emit `trust-gates/receipt/v1`. Reserve `alwaysRequireReview` for high-risk shared infra, auth, or payment repos.

## Step 4: Red-Green Proof

1. Run `scripts/verify.*` on the clean repo and record the green `working_tree_hash` receipt.
2. Temporarily break one invariant and confirm `scripts/verify.*` fails non-zero.
3. Temporarily inject one ratchet-weakening bypass (drop an assertion, hollow a gate guard, symlink a test, or add `.skip(` against a committed or disposable baseline) and confirm `scripts/gate-check.*` exits `2`; optionally add `:latest` and verify `review_gate.required = true`.
4. Restore clean state and re-run `scripts/verify.*` for the final receipt.
