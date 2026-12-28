# Playbook: `repair` — Restore Broken `.trust-gates/` or External Setup

Goal: Diagnose and non-destructively restore a `broken` (or resolve a `blocked`) Trust Gates setup without weakening baseline gates or overwriting user-authored authoring rules.

## Step 1: Inspect & Classify Read-Only

Run [`inspect-setup.mjs`](../scripts/inspect-setup.mjs) with the matching mode flags (`--in-repo` or `--external` / `--workspace <dir>`):
```sh
node <trust-gates-skill-dir>/scripts/inspect-setup.mjs --repo . [--target-ref <ref>]
```
- **`up-to-date`**: Skip with no edits (in external mode, still inspect informational `footprintLeaks[]` and remove any accidental target-repo files if zero-footprint isolation is intended; tracked in-repo setup is expected when an external binding is merely dormant).
- **`uninitialized`**: Hand off to [`bootstrap`](bootstrap.md).
- **`legacy`** or **`outdated`**: Hand off to [`upgrade`](upgrade.md).
- **`blocked`**: Sandbox denied reading the external workspace — ask the owner to grant read/write access to the external directory or confirm an accessible persistent out-of-repo path (never silently fall back to writing inside `<target>`).
- **`broken`**: Review every entry in `reasons[]` before touching any file.

## Step 2: Repair Only What Is Broken (Non-Destructively)

Apply minimal, confirmed fixes matching the reported `reasons[]` per [harness/project-config.md](../harness/project-config.md):
- **Dual config conflict** (both `.trust-gates/config.json` and `trust-gates.json`, or both external `config.json` and `trust-gates.json`): Confirm with the owner which config is authoritative, preserve all baseline gates without weakening, and remove the duplicate file.
- **Invalid or missing `.trust-gates/.gitignore` / conflicting root `.gitignore`** *(in-repo)*: Restore required `*.local.*` and `runtime/` entries from [`trust-gates.gitignore`](../assets/templates/trust-gates.gitignore) while preserving non-conflicting user lines; remove broad root `.gitignore` patterns that ignore tracked `.trust-gates/` files.
- **Invalid `config.json` / `config.local.json` or `repoId` mismatch**: Repair schema errors against [`trust-gates.schema.json`](../assets/templates/trust-gates.schema.json), [`trust-gates.external.schema.json`](../assets/templates/trust-gates.external.schema.json), or [`trust-gates.local.schema.json`](../assets/templates/trust-gates.local.schema.json) without weakening declared `gates[]`.
- **Invalid `rulesFile` / `rules.md`** (missing explicit `rulesFile`, invalid UTF-8, untracked/gitignored in-repo, symlink, escaping or ephemeral `runtime/`/`worktrees/` path, or collision with config/baseline/`receiptPath`/`--change-gates`): Surface the exact violation to the owner and fix tracking, `.gitignore`, path, or conflicting `receiptPath` without silently altering user rule semantics.
- **Unsafe external directory or accidental footprint leaks**: Relocate external state strictly outside `<target>`, `.git/`, symlinks, and volatile temp dirs, and remove any accidental untracked target-repo files surfaced in `footprintLeaks[]` (confirming with the owner before removing tracked files).

Never weaken baseline gates during repair; any in-repo change to `.trust-gates/config.json` or `.trust-gates/.gitignore` still requires explicit human authorization (`--human-approved`).

## Step 3: Re-Verify

1. Re-run `inspect-setup.mjs --repo .` with matching flags and confirm `intact: true`, `reasons: []`, and `state: "up-to-date"` (or `"outdated"` if a separate `upgrade` is still pending).
2. Run `run-gates.mjs` (`--human-approved` if in-repo gate config/gitignore changed) and confirm `overall_status: "passed"` with a fresh `working_tree_hash` receipt.
