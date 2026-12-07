# Playbook: `verify` — Receipt-Backed Change Verification

Goal: Replace *"looks good, tests passed"* with deterministic git/gate verification, bound receipts, and unbiased independent review.

Read [../references/gate-rules.md](../references/gate-rules.md) for exact pattern lists and edge-case rules.

## Step 1: Pre-Flight & Run Repo Gates (Script-First, Timed + Bounded)

1. Run Fail-Closed Pre-Flight (`git -C <repo> rev-parse --is-inside-work-tree`, monorepo `--relative` scope, valid `<base>` ref — see [../references/gate-rules.md](../references/gate-rules.md)).
2. **Script-First Rule**: Check if the repo already has bootstrapped deterministic gate scripts (`scripts/verify*`, `scripts/gate-check*`, `Makefile verify`, `package.json` `verify`, etc.). When present, **execute those repo-owned deterministic scripts directly** instead of manually re-checking diffs by eye.
3. Otherwise identify the repo's configured L0/L1 gate commands (`package.json`, `Makefile`, `.github/workflows/*`, `pyproject.toml`, `Cargo.toml`, etc.). If zero gates exist or ran without explicit diff-only authorization, report `overall_status: "failed"` immediately (anti-fake-green).
4. Run each gate fresh after the final edit, recording `status`, `exit_code`, and `duration_ms` vs budget (`L0 <= 5s`, `L1 <= 60s`). Flag any `over_budget_gates`, and treat `# skipped` / `SKIP` / `xfailed` counts as fake green.

## Step 2: Enforce Deterministic Diff & Monotonic Ratchet Checks

Use the repo's bootstrapped `gate-check` script if present; if unbootstrapped, run the exact `git` checks from [../references/gate-rules.md](../references/gate-rules.md) Sections 2–4 (`git diff --relative --name-status -M <base>`, `git diff --relative -U0 <base>`, `git diff --relative --numstat -z <base>`, and `git ls-files --others --exclude-standard -z`) and recommend running `bootstrap` to lock determinism into repo code:
- Check all **Monotonic Ratchet** conditions (`D` deleted test/gate, `T` symlink replacement, `M`/`R` shrunk assertion counts or grown skip/only counts, gate config/command weakening).
- Compute `working_tree_hash` (including untracked file contents).

**If `gate_weakening.detected` is `true`**:
- **STOP immediately.** Do not approve, commit, or bundle gate relaxations inside feature/bugfix changes.
- Report the exact `gate_weakening.violations` and require explicit human approval.

## Step 3: Enforce Deterministic Review Escalation (`review_gate`)

Check `review_gate.reasons` (`protected_paths:`, `new_files:`, `anti_bypass_pattern:`, `blast_radius:`, `execution_signal:`, `always_require_review:`, `gate_config_invalid:`, `gate_weakening:`).

If `review_gate.required` is `true`, perform an **independent L2 read-only review**:
- **Multi-agent / subagent setup**: Spawn a fresh-context **read-only** reviewer (preferably a different model or clean worker) given *only* the task goal, `git diff`, receipt, and contract docs — never the implementation chat history.
- **Single-agent setup**: Switch explicitly into a **cold read-only audit pass** — do not edit files; read full `git status`, `git diff`, and contract docs; check main path + legacy compatibility + Type A/B/C rollback readiness; challenge whether any assertion was weakened or fitted to buggy behavior.

## Step 4: Emit Bound Receipt & Passive `GATE_PROPOSAL`s

During every L2 review (especially on `new_files:` or rework), answer:
> *"Did this change expose a new surface, config, or failure mode that existing L0/L1 gates would miss next time?"*

Output the complete `trust-gates/receipt/v1` summary (with `working_tree_hash` and `GATE_PROPOSAL: <additive check or protected path>` items) before claiming completion.
