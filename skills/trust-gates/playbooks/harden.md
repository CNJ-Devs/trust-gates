# Playbook: `harden` — Turn Failures or Promoted Checks into Proven Gates

Goal: Encode recurring failures — or promoted `promote:gate` invariants from [`verify`](verify.md) — as minimal, verified permanent gates without creating bloated or spurious rules.

## Step 1: Root-Cause & Layer Selection

1. Identify the concrete gap: either why L0/L1 missed an observed failure (missing invariant, mock hiding runtime behavior, skipped test exiting `0`), or which invariant validated by a `promote:gate` check from [`verify`](verify.md) should guard future changes permanently.
2. Prefer **L0 static checks** (`< 1s` per check, `<= 5s` total for L0, unless an explicit project budget override applies per [gate rules §5](../references/gate-rules.md#5-project-local-authoring-rules-scope-precedence--non-overridable-floor)). Use **L1 real-artifact E2E** when protocol, wiring, or state behavior requires it, honoring any repository invocation conventions in optional project-local `rules.md`/`rulesFile`.

## Step 2: Admission & False-Positive Check

- **Derive only from concrete evidence**: Map every new gate to an observed failure/bypass or an accepted `promote:gate` invariant — never extrapolate rules from coincidental properties of existing code (spurious invariants).
- **False-Positive Check**: Verify the rule will not block plausible legitimate future extensions.
- **Keep additions tight**: Reserve prose (`AGENTS.md` or `.trust-gates/rules.md`) for judgment code cannot check.

## Step 3: Mandatory Red-Green Proof & Separate Gate Track

1. **Red**: Temporarily re-introduce the exact fault (or violate the promoted invariant) and verify the new check fails non-zero with the expected signal.
2. **Local Green**: Restore the fix and confirm the new check passes locally.
3. **Separate track, human authorization & formal receipt**: Additive regression tests (e.g., in `tests/`) may ship with their change; gate upgrades (`.trust-gates/config.json`, gate scripts, CI workflows) must land in a dedicated change, verify fault-catch rate, false-positive/latency cost, and justified complexity, and obtain **explicit human authorization** before running formal `verify` (recording `human_approved: true` when `gate_change` or `gate_weakening` is detected — in-repo gate edits or weakening changes; non-weakening external additions do not trigger `gate_change`) to emit the final `working_tree_hash` passing receipt *(in external mode, explicitly re-lock `<external-dir>/baseline.json` per [harness/project-config.md §1](../harness/project-config.md#1-unified-state-root-state-root--mode-precedence) when adding or updating baseline gates)*.
