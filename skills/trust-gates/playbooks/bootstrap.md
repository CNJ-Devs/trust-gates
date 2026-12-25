# Playbook: `bootstrap` — Establish Minimal Native Gates

Goal: Give any repo fast, trustworthy, repo-native L0/L1 gates without bloat.

## Step 1: Classify Repo & Confirm Core Invariants

Inspect layout, tooling, and runtime surfaces read-only. Name **3-5 non-negotiable invariants** (main happy path against built artifacts, backward compatibility, contract/safety boundaries) and **confirm the invariants with the human owner** before locking them into repo gates.

## Step 2: Pick a Lean Stack Profile (`L0 <= 5s`, `L1 <= 60s`)

| Stack | L0 Fast Static (`<= 5s`, every edit) | L1 Real-Artifact Check (`<= 60s`, on change) |
| :--- | :--- | :--- |
| **Web / Fullstack** | Typecheck + lint + route/env contract + bundle check | Build + SSR/API smoke against test DB |
| **Backend API** | Compile/typecheck + OpenAPI/proto check | Boot server + core endpoints + legacy payload |
| **CLI / Library** | Compile/check + help/export + bin permissions | Run built binary on temp workspace + compat fixture |
| **Infra / Docker** | Syntax + `compose config` topology/tag/port check | Ephemeral boot + auth/health + config smoke |
| **Data / Pipelines** | SQL/schema lint + idempotency check | Temp-DB migration from old snapshot + old-data read |

## Step 3: Scaffold Repo-Owned Gate Scripts

Ask the owner whether to use the [Node starter pack](../assets/node/) (Node >= 20) or the repo's native tooling. For Node, copy both scripts into `scripts/` and tailor `trust-gates.example.json` as `trust-gates.json` (wire verification into CI where applicable) — or, when zero files may be added to `<target>`, run `node <trust-gates-skill-dir>/assets/node/run-gates.mjs --repo <target> --workspace <ext-dir>` directly (adding `--allow-empty-gates` only for ratchet-only use; see [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2)).

1. Implement the ratchet check and tree hash in `scripts/gate-check.*` using the [gate rules](../references/gate-rules.md). Stop on invalid inputs or unauthorized gate changes. Unapproved weakening must exit `2`.
2. In `scripts/verify.*`, run the ratchet check before the repo's L0/L1 gates. Fail on an empty run without an explicit override or on unexpected skipped tests. Emit a `trust-gates/receipt/v2` receipt with the tree hash, gate durations, and budgets. Keep `"receiptPath": null` for stdout-only, or point it to a gitignored path (e.g., `.trust-gates/receipt.json`) after adding that path to `.gitignore` (see [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2)).

## Step 4: Red-Green Proof

1. Run `scripts/verify.*` on the clean repo and record the green `working_tree_hash` receipt.
2. Temporarily break one invariant and confirm `scripts/verify.*` fails non-zero.
3. Temporarily inject one ratchet-weakening bypass (drop an assertion, hollow a gate guard, symlink a test, or add `.skip(` against a committed or disposable baseline) and confirm `scripts/gate-check.*` exits `2`.
4. Restore clean state and re-run `scripts/verify.*` for the final receipt. *(In strict zero-footprint external mode, run step 2 against a disposable temp clone of `<target>`, and step 3 either on that clone or by temporarily weakening `<ext-dir>/trust-gates.json` against its locked baseline and restoring it, without touching `<target>` or `.git/`.)*
