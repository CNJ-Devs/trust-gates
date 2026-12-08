# Playbook: `rollback` — Reversibility Classification & Safe Recovery

Goal: Pre-merge gates stop known failures; fast, tested rollback covers unknown production failures.

## Step 1: Classify the Change Before Merging

| Class | Examples | Required Gate & Rollback Standard |
| :--- | :--- | :--- |
| **Type A: Stateless / Reversible** | App/UI/CLI logic, read-only scripts, non-security static configs | Pin lockfiles and image tags (ban `:latest` and `@latest`); atomic commits for instant `git revert`. |
| **Type B: Stateful / Backward-Compatible** | Additive DB columns/indexes, stateful config upgrades, additive API fields, feature flags | **Expand-and-Contract** (old code tolerates new schema/state) + immediate pre-change snapshot/backup. |
| **Type C: Irreversible / High-Blast / Security-Boundary** | Dropping tables/columns, destructive backfills, external emails/payments, DNS/cert cuts, **or relaxing security/network/auth boundaries** (e.g., exposing internal DB ports) | Highest review tier + dry-run on disposable copy + verified pre-flight backup **and** explicit compensation/recovery plan + explicit human sign-off. |

## Step 2: Check Rollback Killers

Block new or touched occurrences during `verify` (log pre-existing untouched occurrences in backlog unless a whole-tree gate fails): (1) floating `:latest`/`@latest` tags (`git revert` cannot undo upstream drift), (2) paired app+state lock-in without snapshot pairing, and (3) untested backup scripts without restore verification.

## Step 3: Type B/C Drill Checklist

Before approving any Type B or Type C change, confirm: (1) pre-cutover snapshot taken, (2) restore tested end-to-end on a disposable copy, and (3) post-restore smoke check verifies data integrity and user identity with a **fresh session**.
