# Playbook: `prune` — Reverse Gate Ablation & Anti-Bloat Hygiene

Goal: Prevent the monotonic ratchet from turning your repo into a slow, flaky CI monster. Maximize bugs caught per second of wait time.

## When to Trigger `prune`

- Any gate exceeds its latency budget (`over_budget_gates` non-empty / `prune_recommended: true`).
- A check exhibits **any flakiness** (false red without code change).
- Combined local L0 + L1 runtime drifts past team tolerance (typically `> 60-90s`).

## Step 1: Quarantine Flaky Gates Immediately

One flaky gate trains humans and agents to ignore red builds. For any flaky check:
1. Diagnose root cause (shared port, race condition, wall-clock sleep, external network call, stale cache).
2. Fix determinism immediately or demote it out of the blocking loop — requires **explicit human sign-off** under the monotonic ratchet.

## Step 2: Reverse Gate Ablation (Never Ablate on Green Code!)

**Critical rule**: Removing any gate on healthy green code still produces green — that proves nothing. You must ablate against a **Fault Matrix**:

1. Assemble **5-10 representative faults**: past real bugs, core invariant violations (broken schema, exposed DB port, legacy config break, skipped assertion, unpinned `:latest`), and synthetic mutations.
2. Record each gate's cost and marginal value:
   - `duration_ms` (from verification receipts)
   - `unique_faults_caught`: faults caught **only** by this gate (not already caught by a faster L0 or another L1 gate)
   - `false_positive_rate`: spurious failures across recent runs
3. Classify each candidate:
   - **`unique_faults_caught == 0` and slow**: Candidate to **delete** or **demote** (redundant — already covered by faster gates).
   - **`unique_faults_caught > 0` but slow**: Candidate to **shift left** (replace slow L1 runtime test with a fast L0 static/contract check).
   - **High `unique_faults_caught`, fast, zero flake**: **Keep and protect**.

## Step 3: Human-Approved Pruning

Because deleting or demoting a gate intentionally lowers a threshold or removes a check, it triggers `gate_weakening = true`. Present the **Fault Matrix + Time-Saved Table** to the human owner for explicit approval, and land pruning in its own clean commit.
