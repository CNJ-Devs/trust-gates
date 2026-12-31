# Playbook: `bootstrap` — Establish Zero-Copy `.trust-gates/` or External Gates

Goal: Give any repo — existing codebase or Day-0 empty/pre-code repo — fast, trustworthy L0/L1 verification gates inside `.trust-gates/` (or a symmetrical zero-footprint external workspace) with **zero copied runner scripts** inside the target repository.

## Choose Your Path

- **Pre-Flight First**: Always run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) read-only first (`node <trust-gates-skill-dir>/scripts/inspect-setup.mjs --repo . [--in-repo | --external] [--workspace <dir>]`). Continue only if `state: "uninitialized"` (skip on `up-to-date`, hand off to [`upgrade`](upgrade.md) on `legacy` or `outdated`, and [`repair`](repair.md) on `broken` or `blocked`).
- **Path A — Existing-Code Repo**: Has source code, tooling, and runnable build/test commands. Follow Steps 1–4 below.
- **Path B — Day-0 Empty / Pre-Code Repo** (including `unborn HEAD` with 0 commits or docs-only repos): No runnable source/test commands exist yet. Follow the **Day-0 Path** below.

## Context Resolution & Prompting

Before asking the owner anything, resolve storage mode (in-repo vs. external `--workspace` / `--external`), `receiptPath`, and explicit owner choices from the user's request, repository context, or calling workflow first — then load any optional project-local `rules.md` / `rulesFile` for that resolved mode's authoring conventions per [harness/project-config.md §5](../harness/project-config.md#5-deterministic-project-local-authoring-rules-rulesfile--rulesmd) and [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-scope-precedence--non-overridable-floor) (`rules.md` never settles storage mode, target-repo write authorization, or baseline invariant confirmation):

- **Inherit resolved choices**: Never re-ask a decision that context already settles — including **storage mode**, **receipt location** (`receiptPath`), or concrete Path A baseline invariants that the human owner already explicitly specified.
- **Keep implementation defaults quiet**: Do not interrupt the owner over low-level plumbing (`receiptPath` or runner invocation details). Default `receiptPath` to `null` (stdout-only) unless context specifies a path (e.g., `.trust-gates/runtime/receipt.json` or a caller-supplied gitignored or external path).
- **Ask only for genuine unresolved policy decisions**: Prompt concisely only when **storage mode** (or an ambiguous multi-remote `repoId` in external mode) is genuinely unresolved, or when locking concrete Path A baseline invariants that the human owner has not already explicitly specified.

## Path A: Existing-Code Repos

### Step 1: Classify Repo & Confirm Core Invariants

Inspect layout, tooling, and runtime surfaces read-only. Name **3–5 non-negotiable invariants** (main happy path against built artifacts, backward compatibility, contract/safety boundaries) and **confirm the invariants with the human owner** before locking them into `<state-root>/config.json` — skipping confirmation only when the human owner already explicitly specified those concrete baseline invariants (generic setup defaults, a calling workflow, or project-local `rules.md` never waive human confirmation of baseline invariants).

### Step 2: Pick a Lean Stack Profile (`L0 <= 5s`, `L1 <= 60s`)

| Stack | L0 Fast Static (`<= 5s`, every edit) | L1 Real-Artifact Check (`<= 60s`, on change) |
| :--- | :--- | :--- |
| **Web / Fullstack** | Typecheck + lint + route/env contract + bundle check | Build + SSR/API smoke against test DB |
| **Backend API** | Compile/typecheck + OpenAPI/proto check | Boot server + core endpoints + legacy payload |
| **CLI / Library** | Compile/check + help/export + bin permissions | Run built binary on temp workspace + compat fixture |
| **Infra / Docker** | Syntax + `compose config` topology/tag/port check | Ephemeral boot + auth/health + config smoke |
| **Data / Pipelines** | SQL/schema lint + idempotency check | Temp-DB migration from old snapshot + old-data read |

### Step 3: Write Zero-Copy `<state-root>` Config (Never Copy Runner Scripts)

Follow [harness/project-config.md §§1–2](../harness/project-config.md#1-unified-state-root-state-root--mode-precedence) and resolve the immutable Trust Gates `ref` (strict SemVer 2.0.0 release tag or full commit SHA — 40-char SHA-1 / 64-char SHA-256; never `main`/`HEAD`):

1. **In-repo mode**:
   - Create `.trust-gates/.gitignore` from [`trust-gates.gitignore`](../assets/templates/trust-gates.gitignore) (do **not** edit root `.gitignore`).
   - Write `.trust-gates/config.json` conforming to [`trust-gates.schema.json`](../assets/templates/trust-gates.schema.json) (`version: 2`, immutable `ref`, `receiptPath`, and confirmed `gates[]`).
   - Do **not** copy `gate-check.mjs` or `run-gates.mjs` into `<target>/scripts/`. Invoke the skill runner locally (`node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo .`) and wire CI per [harness/project-config.md §2](../harness/project-config.md#2-zero-copy-runner-execution-local--ci).
2. **External zero-footprint mode**:
   - Write `<external-dir>/config.json` conforming to [`trust-gates.external.schema.json`](../assets/templates/trust-gates.external.schema.json) (`version: 2`, immutable `ref`, canonical `repoId`, `receiptPath`, and confirmed `gates[]`), keeping **0 runner-managed files** inside `<target>` and `.git/`. Because the runner guarantees zero target-repo footprint only for its own managed state (`baseline.json`, receipts, config), strict end-to-end zero-footprint also requires read-only gate commands or redirected command output per [harness/project-config.md §1](../harness/project-config.md#1-unified-state-root-state-root--mode-precedence).

### Step 4: Red-Green Proof

1. Run `inspect-setup.mjs --repo . --target-ref <ref>` (passing `--external` or `--workspace <dir>` in external mode; confirming `state: "up-to-date"`, `intact: true`) and run `scripts/run-gates.mjs --repo .` (passing `--external` / `--workspace <dir>` in external mode, or `--human-approved` for initial in-repo `gate_change`) on the clean repo to record the green `working_tree_hash` receipt.
2. Temporarily break one invariant and confirm `run-gates.mjs` fails non-zero.
3. Temporarily inject one ratchet-weakening bypass (drop an assertion, hollow a gate guard, symlink a test, weaken `.trust-gates/.gitignore`, or add `.skip(` against a committed or disposable baseline) and confirm `gate-check.mjs` exits `2` (passing `--external` / `--workspace <dir>` in external mode).
4. Restore clean state and re-run `run-gates.mjs` (with matching mode flags) for the final receipt. *(In strict zero-footprint external mode, run step 2 against a disposable temp clone of `<target>`, and step 3 either on that clone or by temporarily weakening `<external-dir>/config.json` against its locked `baseline.json` and restoring it, without touching `<target>` or `.git/`.)*

## Path B: Day-0 Empty / Pre-Code Repos (`unborn HEAD` or Docs-Only)

1. **Resolve placement without inventing gates**: Apply the **storage mode** and `receiptPath` resolved under [Context Resolution & Prompting](#context-resolution--prompting), prompting only if storage mode (or an ambiguous multi-remote `repoId`) is genuinely undecided. Because Day-0 scaffolding locks no product invariants (`"gates": []`), do **not** ask the owner to confirm initial gate locking or low-level receipt plumbing, and do **not** invent placeholder or no-op commands (`true`, `echo ok`). Once in-repo Day-0 bootstrap is requested or settled by the owner, that authorization covers the initial `"gates": []` scaffolding's `--human-approved` `gate_change` in Step 3.1 without a second prompt (Step 4 still requires dedicated human authorization before adding real L0/L1 gates).
2. **Write Day-0 `<state-root>` config with explicit `"gates": []`**:
   - *In-repo*: write `.trust-gates/.gitignore` from [`trust-gates.gitignore`](../assets/templates/trust-gates.gitignore) and `.trust-gates/config.json` (`{ "version": 2, "ref": "<immutable-ref>", "receiptPath": null, "gates": [] }`, adjusting `receiptPath` if resolved). Never copy runner scripts into `<target>/scripts/` and never omit `gates`.
   - *External*: write `<external-dir>/config.json` with `version: 2`, `ref`, `repoId`, `receiptPath`, and `"gates": []` (0 files inside `<target>`).
3. **Day-0 Red-Green Proof**:
   1. Run `inspect-setup.mjs --repo . --target-ref <ref>` (`state: "up-to-date"`, `intact: true`) and `run-gates.mjs --repo .` (passing `--external` / `--workspace <dir>` in external mode, or `--human-approved` for the initial in-repo `gate_change`) and confirm `overall_status: "passed"`, `gates: []`, `empty_gates: true`, and a non-null `working_tree_hash` (on `unborn HEAD`, `base_ref: null`).
   2. Verify the monotonic ratchet fails closed (`exit 2`) against a committed or disposable baseline (in-repo: temporarily deleting/corrupting `.trust-gates/config.json` or `.trust-gates/.gitignore`, or weakening a test file; external: temporarily writing invalid JSON to `<external-dir>/config.json` against locked `baseline.json` using `--external` / `--workspace <dir>`).
   3. Restore clean state and re-run verification (with matching mode flags) to emit the final `trust-gates/receipt/v2` receipt (in external mode, the first valid run atomically seeds `<external-dir>/baseline.json`).
4. **Transition to L0/L1**: Once real source code and tests land, add the repo's actual L0/L1 commands to `gates[]` in a dedicated human-authorized change (`--human-approved` in-repo), run the Path A invariant-break red-green proof, and lock them under the monotonic ratchet (in external mode, re-lock `<external-dir>/baseline.json` via [harness/project-config.md §1](../harness/project-config.md#external-baselinejson-re-lock--recovery) rather than ad-hoc deletion — otherwise reverting to `[]` later will exit `0`). Once locked, removing them back to `[]` exits `2`.
