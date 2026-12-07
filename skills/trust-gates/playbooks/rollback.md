# Playbook: `rollback` — Reversibility Classification & Safe Recovery

Goal: Pre-merge gates prevent known failures; fast, tested rollback covers the remaining unknown failures in production.

## Step 1: Classify the Change Before Merging

| Class | Examples | Required Gate & Rollback Standard |
| :--- | :--- | :--- |
| **Type A: Stateless / Reversible** | App logic, UI, CLI code, read-only scripts, static configs | Pin exact dependency lockfiles and image tags (ban `:latest` and `@latest`); atomic commits so `git revert` or redeployment restores prior behavior in seconds. |
| **Type B: Stateful / Backward-Compatible** | Additive DB columns/indexes, config upgrades, additive API fields, feature flags | Enforce **Expand-and-Contract**: old code must still tolerate new state/schema while rolling back. Take a pre-change backup/snapshot immediately before applying stateful changes. |
| **Type C: Irreversible / High-Blast** | Dropping tables/columns, destructive data backfills, external emails/payments, DNS/cert cuts | Highest review tier + mandatory **dry-run** on staging or disposable copy + verified pre-flight backup + explicit compensation/recovery plan + human sign-off. |

## Step 2: Check for Hidden Rollback Killers

Flag or block these traps during `verify`:
1. **Floating tags (`:latest`, unpinned `@latest`)**: Reverting Git does not revert upstream image or package drift. Pin immutable versions or digests.
2. **Paired upgrade lock-in**: If app `v2` irreversibly mutates state, reverting container `v2 -> v1` fails unless DB snapshot + code rollback stay paired.
3. **Untested restore paths**: A backup script without a real restore-and-verify drill is wishful thinking.

## Step 3: Rollback Drill Checklist (Type B/C Infra & Data Changes)

Before approving major infra or migration changes, confirm:
1. Snapshot taken right before upgrade/cutover?
2. Restore command tested end-to-end on a disposable copy?
3. Post-restore smoke check verifies **same user identity / data integrity** with a fresh session?
