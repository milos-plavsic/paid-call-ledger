# Aide production integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Integrate paid model calls with Aide's shared PostgreSQL infrastructure while preserving the ledger's audit and reconciliation guarantees.

**Architecture:** Add a dependency-free SQL store using an injected transaction/client interface, an integer-safe model pricing module, and an Aide provider wrapper around the existing executor. Publish schema, migration, tests, and deployment documentation.

**Tech Stack:** Node 22+ through Node 24, strict TypeScript ESM, Zod 4 in this package, Vitest, PostgreSQL-compatible SQL, no new runtime package dependency.

**Spec:** `docs/superpowers/specs/2026-12-06-aide-production-integration-design.md`

## Global Constraints

- No runtime dependencies beyond Zod.
- Provider calls remain simulated in tests.
- Aide supplies its existing PostgreSQL client/pool; this package must not create credentials or pools.
- INCONCLUSIVE remains conservative and requires reconciliation or explicit possible-double-charge authorization.

## Review Focus

- Missing provider usage after a successful network response must become inconclusive, not zero cost.
- Pricing arithmetic must reject unsafe rates/tokens and avoid floating-point money errors.
- SQL replay must reject missing/divergent events and serialize concurrent appenders.
- Aide adapter must preserve stable logical keys and provider identity across retries.
- Node 24 and Aide's Zod 3 application boundary must not require sharing Zod runtime objects.

### Task 1: Pricing and Aide adapter

**Files:**

- Create: `src/pricing.ts`
- Create: `src/aide-adapter.ts`
- Test: `test/pricing.test.ts`
- Test: `test/aide-adapter.test.ts`
- Modify: `src/index.ts`, `src/reconciler.ts`

- [ ] Write failing tests for integer pricing, unknown revisions, missing usage, and Aide success/timeout/late-result flows.
- [ ] Run the focused tests and observe the expected missing-module/API failures.
- [ ] Implement `ModelPricingTable`, `TokenUsage`, and `createAideProviderAdapter` with strict Zod validation and bigint-safe conversion.
- [ ] Run focused tests, then the full suite.
- [ ] Commit the pricing and adapter task.

### Task 2: SQL store and migration

**Files:**

- Create: `src/store/sql-store.ts`
- Create: `sql/001_paid_call_ledger.sql`
- Create: `test/sql-store.test.ts`
- Modify: `src/index.ts`, `src/store/types.ts`

- [ ] Write failing tests using an in-memory fake SQL transaction that exercise two concurrent transactions, append/replay, checkpoint mismatch, and integrity refusal.
- [ ] Run focused tests and observe the expected missing implementation failures.
- [ ] Implement `SqlLedgerStore` with injected `SqlExecutor`, singleton ledger-row locking, canonical event persistence, and checkpoint updates in one transaction.
- [ ] Add the PostgreSQL migration with unique sequence/hash constraints and JSON event storage.
- [ ] Run focused tests and the full suite.
- [ ] Commit the SQL store task.

### Task 3: Runtime compatibility, docs, and Aide integration contract

**Files:**

- Modify: `package.json`, `package-lock.json`, `README.md`, `docs/design-decisions.md`
- Create: `docs/aide-integration.md`
- Modify: `.github/workflows/ci.yml`

- [ ] Add Node 24 CI coverage while retaining Node 22 support and verify Zod boundary guidance.
- [ ] Document PostgreSQL setup, Aide pool injection, pricing revisions, operational alerts, and local-vs-production store choice.
- [ ] Add package export examples and integration acceptance tests.
- [ ] Run format, typecheck, build, full tests, audit, package dry-run, and both Node 22/24 verification commands where available.
- [ ] Commit the integration documentation and compatibility task.

### Task 4: Independent review and release verification

- [ ] Dispatch a fresh GPT-6 Luna high reviewer with the original requirements and Aide integration contract.
- [ ] Fix any Critical or Important findings through tests-first changes.
- [ ] Run the final full gate and verify the branch is clean.
