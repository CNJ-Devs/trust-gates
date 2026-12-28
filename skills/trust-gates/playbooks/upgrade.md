# Playbook: `upgrade` — Upgrade `ref` or Migrate Legacy Setup to `.trust-gates/`

Goal: Atomically upgrade an intact v2 setup to a new immutable `ref`, or migrate a legacy v1 layout (root `trust-gates.json` + copied `scripts/gate-check.mjs` / `scripts/run-gates.mjs`, or legacy external `trust-gates.json`) cleanly into the unified `.trust-gates/` / `<external-dir>/` v2 structure without breaking the monotonic ratchet.

## Step 1: Inspect Current Setup (Read-Only)

Run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs):
```sh
node <trust-gates-skill-dir>/scripts/inspect-setup.mjs --repo . --target-ref <immutable-ref>
```
(Pass `--external` / `--workspace <dir>` / `--remote <name>` when operating in external mode.)

- **`up-to-date`**: Skip with no edits.
- **`uninitialized`**: Hand off to [`bootstrap`](bootstrap.md).
- **`broken`** or **`blocked`**: Stop with zero edits and hand off to [`repair`](repair.md) (never bypass a broken setup to run an upgrade).
- **`outdated`**: Follow **Path A (v2 `ref` Upgrade)**.
- **`legacy`**: Follow **Path B (Legacy v1 → v2 Migration)**.

## Path A: v2 `ref` Upgrade (`state: "outdated"`)

1. Confirm the target immutable `ref` with the human owner (and any CI workflow pin updates referencing `CNJ-Devs/trust-gates@<old-ref>`).
2. Update `ref` (and `$schema` if pointing at raw GitHub) atomically in `<state-root>/config.json`, preserving `gates`, `receiptPath`, `rulesFile`, `repoId` (external), and any user-authored `rules.md` untouched.
3. Re-run `inspect-setup.mjs --repo . --target-ref <ref>` confirming `state: "up-to-date"`, `intact: true`.
4. Run `run-gates.mjs` (`--human-approved` for in-repo `gate_change` on `.trust-gates/config.json`) to emit a fresh passing `trust-gates/receipt/v2` receipt.

## Path B: Legacy v1 → v2 Migration (`state: "legacy"`)

### In-Repo Migration (`trust-gates.json` + copied scripts → `.trust-gates/`)
1. Present the exact migration plan from `inspect-setup.mjs` (`legacyArtifacts`) and obtain explicit human authorization (removing previously tracked `scripts/gate-check.mjs` / `scripts/run-gates.mjs` triggers `gate_weakening` and updating config/CI triggers `gate_change`, both requiring explicit `--human-approved` in a standalone migration change).
2. Create `.trust-gates/config.json` conforming to [`trust-gates.schema.json`](../assets/templates/trust-gates.schema.json) (`version: 2`, immutable `ref`, preserving every existing gate in `gates[]` and `receiptPath` — updating `.trust-gates/receipt.json` to `.trust-gates/runtime/receipt.json` if moving out of a whole-dir-ignored `.trust-gates/`).
3. Copy [`trust-gates.gitignore`](../assets/templates/trust-gates.gitignore) to `.trust-gates/.gitignore`. If root `.gitignore` previously ignored the entire `.trust-gates/` directory, remove that broad root entry so tracked `.trust-gates/` files are not ignored.
4. Remove legacy root `trust-gates.json` (avoiding `dual_config_conflict`), move any local override `trust-gates.local.json` to `.trust-gates/config.local.json`, remove legacy copied `scripts/gate-check.mjs` and `scripts/run-gates.mjs` (or `scripts/trust-gates/*.mjs`), and update `AGENTS.md` / CI workflows to invoke `trust-gates` via the zero-copy runner per [harness/project-config.md §2](../harness/project-config.md#2-zero-copy-runner-execution-local--ci).
5. Verify cross-path ratchet continuity and setup integrity:
   - `node <trust-gates-skill-dir>/scripts/inspect-setup.mjs --repo . --target-ref <ref>` → `state: "up-to-date"`, `intact: true`, `legacyArtifacts: []`.
   - `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo . --branch --base <merge-base> --human-approved` (or uncommitted mode before commit) → confirm `gates[]` were not weakened (the cross-path monotonic ratchet compares `<base>:trust-gates.json` against `.trust-gates/config.json`) and `overall_status: "passed"`.

### External Migration (`<ext-dir>/trust-gates.json` → `<ext-dir>/config.json`)
1. Confirm canonical `repoId` and target immutable `ref` with the owner.
2. Write `<ext-dir>/config.json` conforming to [`trust-gates.external.schema.json`](../assets/templates/trust-gates.external.schema.json) (`version: 2`, `ref`, `repoId`, preserving `gates[]` and `receiptPath`), and replace `<ext-dir>/trust-gates.baseline.json` with `<ext-dir>/baseline.json` (matching the preserved gates) only after verifying no gates were weakened.
3. Remove legacy `<ext-dir>/trust-gates.json` (and `<ext-dir>/trust-gates.local.json` → `config.local.json` if present) so no dual-config conflict remains, keeping **0 files** in `<target>`.
4. Re-run `inspect-setup.mjs --repo . --external --workspace <ext-dir> --target-ref <ref>` and `run-gates.mjs --repo . --workspace <ext-dir>` to confirm `state: "up-to-date"` and `overall_status: "passed"`.
