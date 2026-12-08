# Playbook: `harden` — Turn Failures into Proven Gates

Goal: Encode recurring failures as minimal, verified gates without creating bloated or spurious rules.

## Step 1: Root-Cause & Layer Selection

1. Identify why L0/L1 missed the failure (missing invariant, mock hiding runtime behavior, unpinned `:latest`, skipped test exiting `0`).
2. Choose the lowest deterministic layer: prefer **L0 static checks (`< 1s`)** over runtime tests; use **L1 real-artifact E2E** only when protocol, wiring, or state behavior demands it.

## Step 2: Fault-Fixture Admission & False-Positive Check

- **Derive only from real fault fixtures**: Map every new gate to a concrete observed failure or bypass — never extrapolate rules from coincidental properties of existing code (spurious invariants).
- **False-Positive Check**: Verify the rule will not block plausible legitimate future extensions.
- **Keep additions tight**: Protect newly exposed sensitive files in protected paths; reserve prose (`AGENTS.md`/`CLAUDE.md`) for judgment code cannot check.

## Step 3: Mandatory Red-Green Proof & Separate Gate Track

1. **Red**: Temporarily re-introduce the exact fault and verify the new check fails non-zero with the expected signal.
2. **Local Green**: Restore the fix and confirm the new check passes locally.
3. **Separate track, human authorization & formal receipt**: Additive regression tests in `tests/` may ship with their bugfix; gate upgrades (gate scripts, CI workflows, protected paths, gate configs) must land in a dedicated change, pass review on fault-catch rate, false-positive/latency cost, and justified complexity, and obtain **explicit human authorization** before running formal `verify` (`human_approved: true`) to emit the final `working_tree_hash` passing receipt.
