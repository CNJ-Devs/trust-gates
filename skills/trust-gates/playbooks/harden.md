# Playbook: `harden` — Turn Failures into Permanent Gates (With Proof)

Goal: Never correct the same class of failure twice in prose. Encode every real regression or blind spot as an executable gate — and prove it catches the fault.

## Step 1: Root-Cause & Gate-Gap Analysis

When a bug, production incident, or painful review catch happens:
1. Ask **why existing L0/L1 gates let it slip through** (missing invariant? mock hiding real runtime behavior? missing legacy fixture? unpinned `:latest` dependency? skipped test exiting `0`?).
2. Ask **which lowest layer catches it deterministically**:
   - Prefer **L0 static/structural** (schema/config/lint/type invariant, `< 1s`) over slow runtime tests whenever possible.
   - Use **L1 real-artifact E2E** only for wiring, protocol, migration, or cross-component behavior static checks cannot observe.

## Step 2: Write the Smallest Additive Gate

Follow the Monotonic Ratchet discipline ([../references/gate-rules.md](../references/gate-rules.md)):
- Keep additions tightly scoped to the violated invariant (avoid brittle implementation assertions or arbitrary `sleep`s).
- Add newly discovered sensitive files/directories to the project's protected paths list.
- Reserve prose warnings (`AGENTS.md` / `CLAUDE.md`) strictly for nuanced judgment no code check can express.

## Step 3: Mandatory Red-Green Fault Injection (Catch Fake-Green Gates)

An AI-written check that always passes is worse than no check. Before committing any new gate:
1. **Red check**: Deliberately re-introduce the exact bug or violate the invariant temporarily (or test against the pre-fix state).
2. Run the new gate and **observe the non-zero failure** with the expected error signal.
3. **Green check**: Restore the fix, re-run all gates, and verify a passing receipt bound to the clean `working_tree_hash`.
4. Keep pure gate hardening changes separate from unrelated feature work when possible.
