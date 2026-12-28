# Playbook: `bootstrap` — Establish Minimal Native Gates

Goal: Give any repo — existing codebase or Day-0 empty/pre-code repo — fast, trustworthy, repo-native L0/L1 gates without bloat.

## Choose Your Path

- **Path A — Existing-Code Repo**: Has source code, tooling, and runnable build/test commands. Follow Steps 1–4 below.
- **Path B — Day-0 Empty / Pre-Code Repo** (including `unborn HEAD` with 0 commits or docs-only repos): No runnable source/test commands exist yet. Follow the **Day-0 Path** below.

## Context Resolution & Prompting

Before asking the owner anything, resolve storage mode (and any external `--workspace` path), `receiptPath`, and explicit owner choices from the user's request, repository context, or calling workflow first — then load optional project-local `rules.md` for that resolved mode's authoring conventions (see [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-optional); `rules.md` never settles storage mode, target-repo write authorization, or baseline invariant confirmation):

- **Inherit resolved choices**: Never re-ask a decision that context already settles — including **storage mode** (in-repo vs. external `--workspace`), **receipt location** (`receiptPath`), or concrete Path A baseline invariants that the human owner already explicitly specified.
- **Keep implementation defaults quiet**: Do not interrupt the owner to choose low-level plumbing (`receiptPath` or bundled Node starter pack vs. native repository tooling). Default `receiptPath` to `null` (stdout-only) unless context specifies a gitignored or external path, and pick the runner tooling that fits the repository cleanly unless genuinely ambiguous or explicitly requested.
- **Ask only for genuine unresolved policy decisions**: Prompt concisely only when **storage mode** (or an unspecified external `--workspace` path) is genuinely ambiguous (e.g., whether files may be written inside an upstream or third-party checkout) or when locking concrete Path A baseline invariants that the human owner has not already explicitly specified.

## Path A: Existing-Code Repos

### Step 1: Classify Repo & Confirm Core Invariants

Inspect layout, tooling, and runtime surfaces read-only. Name **3-5 non-negotiable invariants** (main happy path against built artifacts, backward compatibility, contract/safety boundaries) and **confirm the invariants with the human owner** before locking them into repo gates — skipping confirmation only when the human owner already explicitly specified those concrete baseline invariants (generic setup defaults, a calling workflow, or project-local `rules.md` never waive human confirmation of baseline invariants).

### Step 2: Pick a Lean Stack Profile (`L0 <= 5s`, `L1 <= 60s`)

| Stack | L0 Fast Static (`<= 5s`, every edit) | L1 Real-Artifact Check (`<= 60s`, on change) |
| :--- | :--- | :--- |
| **Web / Fullstack** | Typecheck + lint + route/env contract + bundle check | Build + SSR/API smoke against test DB |
| **Backend API** | Compile/typecheck + OpenAPI/proto check | Boot server + core endpoints + legacy payload |
| **CLI / Library** | Compile/check + help/export + bin permissions | Run built binary on temp workspace + compat fixture |
| **Infra / Docker** | Syntax + `compose config` topology/tag/port check | Ephemeral boot + auth/health + config smoke |
| **Data / Pipelines** | SQL/schema lint + idempotency check | Temp-DB migration from old snapshot + old-data read |

### Step 3: Scaffold Repo-Owned Gate Scripts

Select the [Node starter pack](../assets/node/) (when Node >= 20 is available and fits the repo cleanly) or the repo's native tooling automatically per [Context Resolution & Prompting](#context-resolution--prompting), prompting only if genuinely ambiguous or explicitly requested. For Node, copy both scripts into `scripts/` and tailor `trust-gates.example.json` as `trust-gates.json` (wire verification into CI where applicable) — or, when zero files may be added to `<target>`, run `node <trust-gates-skill-dir>/assets/node/run-gates.mjs --repo <target> --workspace <ext-dir>` directly (adding `--allow-empty-gates` only when no `gates` array is declared; see [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2)).

1. Implement the ratchet check and tree hash in `scripts/gate-check.*` using the [gate rules](../references/gate-rules.md). Stop on invalid inputs or unauthorized gate changes. Unapproved weakening must exit `2`.
2. In `scripts/verify.*`, run the ratchet check before the repo's L0/L1 gates. Fail closed on missing config, omitted `gates`, or unexpected skipped tests (allow explicit `"gates": []` for Day-0 empty repos, emitting `empty_gates: true`). Emit a `trust-gates/receipt/v2` receipt with the tree hash, gate durations, and budgets. Keep `"receiptPath": null` for stdout-only, or point it to a gitignored scratch path (e.g., `.trust-gates/runtime/receipt.json`) following [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2) and [§5](../references/gate-rules.md#5-project-local-authoring-rules-optional).

### Step 4: Red-Green Proof

1. Run `scripts/verify.*` on the clean repo and record the green `working_tree_hash` receipt.
2. Temporarily break one invariant and confirm `scripts/verify.*` fails non-zero.
3. Temporarily inject one ratchet-weakening bypass (drop an assertion, hollow a gate guard, symlink a test, or add `.skip(` against a committed or disposable baseline) and confirm `scripts/gate-check.*` exits `2`.
4. Restore clean state and re-run `scripts/verify.*` for the final receipt. *(In strict zero-footprint external mode, run step 2 against a disposable temp clone of `<target>`, and step 3 either on that clone or by temporarily weakening `<ext-dir>/trust-gates.json` against its locked baseline and restoring it, without touching `<target>` or `.git/`.)*

## Path B: Day-0 Empty / Pre-Code Repos (`unborn HEAD` or Docs-Only)

1. **Resolve placement without inventing gates**: Apply the **storage mode** (in-repo vs. external `--workspace`) and `receiptPath` resolved under [Context Resolution & Prompting](#context-resolution--prompting), prompting only if storage mode (or an unspecified external `--workspace` path) is genuinely undecided. Because Day-0 scaffolding locks no product invariants (`"gates": []`), do **not** ask the owner to confirm initial gate locking or low-level receipt/tooling plumbing, and do **not** invent placeholder or no-op commands (never add `true`, `echo ok`, or fake assertions just to fill `gates`). Once in-repo Day-0 bootstrap is requested or settled by the owner, that authorization covers the initial `"gates": []` scaffolding's `--human-approved` `gate_change` in Step 3.1 without a second prompt (Step 4 still requires dedicated human authorization before adding real L0/L1 gates).
2. **Scaffold with explicit `"gates": []`**: Copy the starter scripts into `scripts/` (or keep them in an external `--workspace`) and write `trust-gates.json` with `{ "version": 1, "receiptPath": null, "gates": [] }` (adjusting `receiptPath` as chosen). Never omit the `gates` key — an omitted key fails closed.
3. **Day-0 Red-Green Proof**:
   1. Run `scripts/run-gates.mjs` on the clean Day-0 setup (passing `--human-approved` for the initial `gate_change` in-repo) and confirm `overall_status: "passed"`, `gates: []`, `empty_gates: true`, and a non-null `working_tree_hash` (on `unborn HEAD`, `base_ref: null`).
   2. Verify the monotonic ratchet fails closed (`exit 2`) against a committed or disposable baseline (in-repo: temporarily deleting, symlinking, or corrupting `trust-gates.json`, or weakening a test file; external `--workspace`: temporarily writing invalid JSON to `<ext-dir>/trust-gates.json` against the locked baseline, since external symlinked configs fail path validation with `exit 1`).
   3. Restore clean state and re-run verification to emit the final `trust-gates/receipt/v2` receipt (in external `--workspace` mode, the first valid run atomically seeds `trust-gates.baseline.json`).
4. **Transition to L0/L1**: Once real source code and tests land, add the repo's actual L0/L1 commands to `gates[]` in a dedicated human-authorized `gate_change` (`--human-approved`), run the Path A invariant-break red-green proof, and lock them under the monotonic ratchet (in external `--workspace` mode, explicitly replace or remove the old empty `trust-gates.baseline.json` before the next valid run per [gate rules §3](../references/gate-rules.md#3-tree-bound-receipt-working_tree_hash-trust-gatesreceiptv2) so the new L0/L1 gates are permanently locked — otherwise reverting to `[]` later will exit `0`). Once locked, removing them back to `[]` exits `2`.
