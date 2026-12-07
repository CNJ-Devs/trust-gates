# Playbook: `bootstrap` — Establish Minimal Native Gates

Goal: Give any repository fast, trustworthy, repo-native gates in under 10 minutes with zero bloat.

## Step 1: Classify the Repo & Name 3-5 Core Invariants

Inspect the repository layout, build/test tooling, and runtime surfaces (read-only). Before picking tools, write down 3-5 **non-negotiable invariants**:
1. Main happy path against real built artifacts (compiled binary, running API, container stack, or CLI).
2. Backward compatibility (old config files, prior data formats, public API / CLI defaults).
3. Security, privacy, or network/port isolation boundaries.
4. Reversibility (state migrations, pinned dependency/image versions).

## Step 2: Pick a Lean Stack Profile (L0 < 5s, L1 < 60s)

| Stack | L0 Fast Static (< 5s, every edit) | L1 Real-Artifact Check (< 60s, on change) | Key Protected Paths |
| :--- | :--- | :--- | :--- |
| **Web / Fullstack** | Typecheck + lint + route/env contract check + bundle check | Build app + hit critical SSR/API routes against test DB | `package.json`, lockfiles, auth/payment routes, DB schema, CI |
| **Backend API** | Compile/typecheck + OpenAPI/proto check + forbidden pattern scan | Boot compiled server + hit core endpoints + legacy payload fixture | Auth middleware, migrations, contracts, `.env.example` |
| **CLI / Library** | Compile/check + CLI help/contract sync + export/bin permissions | Run built binary on temp workspace + old-config compat fixture | Entrypoints, public exports, manifest/lockfiles, fixtures |
| **Infra / Docker** | Shell/config syntax + `compose config` topology assertions (ports, networks, pinned tags) | Ephemeral stack boot + real auth/health flow + backup-and-restore drill preserving identity | `compose*.yml`, `Dockerfile*`, `Caddyfile*`, `*backup*`, `*restore*`, `*contract*.md` |
| **Data / Pipelines** | SQL/schema lint + idempotency checks + ban unguarded destructive ops | Dry-run or temp-DB migration from previous schema snapshot + old-data read test | `*.sql`, `migrations/**`, ETL schemas, backfill scripts |

## Step 3: Scaffold Repo-Owned Deterministic Gate Scripts

Generate two lightweight, executable scripts **inside the target repository using its own native language** (Node `.mjs`, Python `.py`, Bash, Go, or `Makefile` targets) — plus CI wiring if the repo uses CI:

1. **Deterministic Diff & Ratchet Gate (`scripts/gate-check.*`)**:
   Encode the deterministic rules from [../references/gate-rules.md](../references/gate-rules.md) directly as repo-owned code:
   - Fail-closed `--repo` / `--base` check (unborn `HEAD` allowed; invalid repo/ref fails non-zero) and monorepo `--relative` scoping.
   - Protected paths, new files (`--diff-filter=A` + untracked), anti-bypass & floating-tag scan (`:latest`, `@latest`, `.skip`, `.only`, `--no-verify`), and blast-radius limits.
   - Monotonic ratchet comparing `<base>` vs working tree (`D` deleted test/gate, `T` symlink replacement, `M`/`R` shrunk assertion counts or grown skip/focus counts, and gate config/command tampering), exiting `2` on `gate_weakening`.
   - Deterministic `working_tree_hash` including untracked file contents.

2. **Budgeted Verification Entrypoint (`scripts/verify.*`)**:
   Chain the repo's minimal L0 (`<= 5s`) and L1 (`<= 60s`) gates + `gate-check` into one command:
   - Refuse 0-gate fake-green runs; treat skipped tests in a passing runner as non-zero or flagged.
   - Measure `duration_ms` per gate against `budget_ms` and surface `over_budget_gates` / `prune_recommended`.
   - Emit the structured `trust-gates/receipt/v1` bound to `working_tree_hash`.
   - Document protected paths and thresholds in repo config or `AGENTS.md` (built-in defaults in [../references/gate-rules.md](../references/gate-rules.md) remain active). Reserve "always require review" for high-risk shared infra, auth, or payment repos.

## Step 4: Prove Both Business Invariants and the Ratchet (Red -> Green)

Before declaring `bootstrap` complete:
1. Run `scripts/verify.*` on the clean repo and record the passing `working_tree_hash` receipt.
2. **Invariant check**: Deliberately break one key business invariant temporarily, run `scripts/verify.*`, and confirm it **fails non-zero**.
3. **Ratchet check**: Temporarily inject one bypass (e.g., drop an assertion, replace a test with a symlink, or add `.skip(`/`:latest`), run `scripts/gate-check.*`, and confirm it **exits `2` (`gate_weakening`)**.
4. Restore clean state and re-run `scripts/verify.*` for the final green receipt.
