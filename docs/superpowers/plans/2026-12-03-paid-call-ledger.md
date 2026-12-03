# Paid Call Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and publish a production-quality local paid-call ledger that atomically reserves cost, settles measured usage, preserves uncertainty, prevents unapproved duplicate dispatch, and verifies a hash-chained audit history.

**Architecture:** A domain service writes versioned immutable events through a storage transaction interface. `FileLedgerStore` serializes processes with a local directory lock, replays JSONL, durably appends event batches, and advances a non-authoritative head checkpoint. Reconciliation and execution are provider-neutral, with deterministic simulated adapters for tests.

**Tech Stack:** Node.js 22, strict TypeScript, ESM, Zod, Vitest, npm, GitHub Actions

**Spec:** `docs/superpowers/specs/2026-12-03-paid-call-ledger-design.md`

## Global Constraints

- Node.js 22; strict TypeScript; ESM only.
- Zod is the only runtime dependency.
- Money inputs are non-negative safe-integer micro-units; aggregate arithmetic uses `bigint`.
- The file implementation supports one local host, not network filesystems or multiple hosts.
- No real provider calls or credentials in code/tests.
- Every durable state change is a strict-schema, hash-chained event.
- Public and CLI inputs are validated; errors have stable codes.

## Review Focus

- A process crash at every log/checkpoint boundary must roll forward or fail closed without losing an acknowledged event (Task 2 tests).
- A stale-lock observer must never reap a successor lock, and malformed ownership must fail closed (Task 2 tests).
- Timeout, transport loss, duplicate late callbacks, and conflicting resolution must preserve one valid financial outcome (Task 4 tests).
- Expiry at the dispatch boundary and UTC-day rollover must neither leak budget nor dispatch an expired reservation (Task 3 tests).
- Provider/account/attempt identity and manual evidence must prevent reconciliation against the wrong adapter or insufficient proof (Task 4 tests).

---

## File map

- `src/domain/schema.ts`: branded inputs, event/evidence/resolution Zod schemas, inferred public types.
- `src/domain/errors.ts`: stable `LedgerError` codes and structured context.
- `src/domain/hash.ts`: fixed-order event serialization and SHA-256 chaining.
- `src/domain/replay.ts`: event transition validation and derived ledger state.
- `src/store/types.ts`: storage transaction and verification interfaces.
- `src/store/file-lock.ts`: staged directory lock and conservative stale recovery.
- `src/store/file-store.ts`: JSONL/checkpoint durability, replay, recovery, verification.
- `src/ledger.ts`: policies, cap accounting, reservations, expiry, evidence, reconciliation, status.
- `src/executor.ts`: reserve/dispatch/provider/timeout/late-result orchestration.
- `src/reconciler.ts`: adapter lookup contract and automatic/manual reconciliation helpers.
- `src/simulator.ts`: deterministic lookup and no-lookup simulated providers.
- `src/cli.ts`: `status`, `verify`, `reconcile`, and `expire` commands.
- `src/index.ts`: explicit public exports.
- `test/`: focused unit, integration, child-process, CLI, and acceptance tests.

### Task 1: Package foundation, schemas, hashing, and replay

**Files:**

- Create: `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.editorconfig`
- Create: `src/domain/schema.ts`, `src/domain/errors.ts`, `src/domain/hash.ts`, `src/domain/replay.ts`, `src/index.ts`
- Test: `test/schema.test.ts`, `test/replay.test.ts`

**Interfaces:**

- Produces: `LedgerEvent`, `UnhashedLedgerEvent`, `LedgerState`, `LedgerError`, `hashEvent(event, previousHash)`, `replayEvents(events)`.
- Event types include `ledger_initialized`, `policy_configured`, `call_reserved`, `call_dispatched`, `call_inconclusive`, `evidence_recorded`, `call_resolved`, `retry_authorized`, `reservation_expired`, and `storage_recovered`.

- [ ] Write failing schema tests for strict unknown-field rejection, unsafe/negative cost rejection, outcome/evidence requirements, and provider identity.
- [ ] Run `npm test -- test/schema.test.ts`; expect missing modules/failures.
- [ ] Add Node/TypeScript/ESM package configuration and implement Zod schemas plus `LedgerError`.
- [ ] Run schema tests; expect pass.
- [ ] Write failing hash/replay tests for deterministic SHA-256, sequence/previous-hash checks, legal transitions, charged-key reuse refusal state, `EXPIRED`/`not_sent` reuse state, and `bigint` totals beyond `Number.MAX_SAFE_INTEGER`.
- [ ] Implement fixed-order serialization, event hashing, and pure replay with exhaustive event switching.
- [ ] Run `npm test -- test/replay.test.ts` and `npm run typecheck`; expect pass.
- [ ] Commit with `feat: define ledger events and replay`.

### Task 2: File lock, durable append, recovery, and verification

**Files:**

- Create: `src/store/types.ts`, `src/store/file-lock.ts`, `src/store/file-store.ts`
- Test: `test/file-lock.test.ts`, `test/file-store.test.ts`, `test/fixtures/store-crash-worker.ts`

**Interfaces:**

- Produces: `LedgerStore.transact<T>(fn: (tx: LedgerTransaction) => Promise<T>): Promise<T>`, `LedgerTransaction.state`, `LedgerTransaction.append(events): Promise<void>`, `LedgerStore.read()`, `LedgerStore.verify()`.
- Produces: `FileLedgerStore({ directory, clock?, lockOptions?, faultInjector? })`; fault injection is test-only constructor plumbing, not a public export.

- [ ] Write failing lock tests for mutual exclusion, timeout, staged-owner crash debris, dead-PID stale recovery, malformed-owner failure, and token-specific reaper protection.
- [ ] Implement staged-directory acquisition, owner token validation, bounded jitter, safe release, and conservative token-specific reclaim.
- [ ] Run `npm test -- test/file-lock.test.ts`; expect pass on Windows and no timing flakes locally.
- [ ] Write failing store tests for initialization, atomic event batches, log fsync before checkpoint, valid-suffix roll-forward, partial-tail quarantine/recovery event, missing/behind/divergent checkpoint failure, and read-only verify.
- [ ] Implement JSONL streaming parse, checkpoint temp-write/sync/rename, directory sync where supported, append batches, and crash recovery.
- [ ] Write tamper tests that edit, insert, and delete first/interior/final lines and assert the reported physical or expected line.
- [ ] Run `npm test -- test/file-store.test.ts`; expect pass.
- [ ] Run a child-process fault matrix around append/log-sync/checkpoint-temp/checkpoint-rename and verify every surviving state is valid or explicitly rejected.
- [ ] Commit with `feat: add durable file ledger store`.

### Task 3: Policies, cap accounting, reservation, idempotency, and expiry

**Files:**

- Create: `src/ledger.ts`
- Test: `test/ledger.test.ts`, `test/parallel-cap.test.ts`, `test/fixtures/reserve-worker.ts`

**Interfaces:**

- Produces: `PaidCallLedger.initialize(config)`, `configurePolicy(input)`, `reserve(input)`, `markDispatched(input)`, `markInconclusive(input)`, `expire()`, `status()`, `verify()`.
- `reserve` requires `logicalKey`, `runId`, `estimatedCostMicros`, provider identity, and `{mode:'exact', revision}|{mode:'latest'}`.
- `status` returns typed `bigint` totals; `toJsonStatus` returns decimal strings.

- [ ] Write failing tests for per-run/day boundaries, settlement-independent reservation exposure, exact/latest policy revision behavior, UTC rollover, and over-cap error codes.
- [ ] Implement initialization, durable policy revisions, `bigint` cap computation, and atomic expiry-plus-reserve batches.
- [ ] Write failing idempotency tests for restart/handover, charged resolution refusal, safe new attempt after `EXPIRED`/`not_sent`, retry authorization consumption, and attempt numbering.
- [ ] Implement reservation and dispatch transition checks, including TTL refusal/materialized expiry at dispatch.
- [ ] Write failing child-process test where two callers race for one remaining day-cap slot; assert exactly one reservation.
- [ ] Write failing lock-wait test that changes policy before acquisition; exact revision refuses and explicit latest mode applies it.
- [ ] Run `npm test -- test/ledger.test.ts test/parallel-cap.test.ts`; expect pass.
- [ ] Commit with `feat: enforce caps and idempotent reservations`.

### Task 4: Execution, late settlement, evidence, and reconciliation

**Files:**

- Create: `src/reconciler.ts`, `src/executor.ts`, `src/simulator.ts`
- Test: `test/executor.test.ts`, `test/reconciliation.test.ts`, `test/crash-reconcile.test.ts`, `test/fixtures/crash-after-dispatch-worker.ts`

**Interfaces:**

- Produces: `ProviderAdapter` with durable `providerId`, `accountScope`, `lookupKeyFor(attempt)`, and `call(input)`; `LookupCapableAdapter` optionally adds `lookup(input)`.
- Produces: `executePaidCall({ ledger, adapter, request, estimate, timeoutMs, policy, clock? })`.
- Produces ledger methods `recordEvidence`, `resolve`, `reconcileWith`, and `authorizeAndReserveRetry`.

- [ ] Write failing shared scenario tests for lookup/no-lookup simulators: success, pre-send failure, timeout, lost response, late response, and ambiguous transport failure.
- [ ] Implement deterministic simulators and executor; attach guarded late promise handlers so a post-timeout response settles the original attempt.
- [ ] Write failing exactly-once tests for duplicate identical late delivery and conflicting second settlement.
- [ ] Implement idempotent identical resolution and conflict rejection without invalid event append.
- [ ] Write failing evidence tests: aggregate report is non-resolving; measured requires usage proof; assumed charges reservation; not-sent requires lookup proof or explicit operator attestation; provider/account mismatch refuses.
- [ ] Implement evidence recording, lookup reconciliation, manual resolution, and possible-double-charge retry authorization.
- [ ] Write child-process crash/handover tests after reserve/dispatch for lookup and no-lookup providers; reconcile from another process and assert durable outcome.
- [ ] Run `npm test -- test/executor.test.ts test/reconciliation.test.ts test/crash-reconcile.test.ts`; expect pass.
- [ ] Commit with `feat: reconcile uncertain provider calls`.

### Task 5: CLI and package surface

**Files:**

- Create: `src/cli.ts`
- Modify: `src/index.ts`, `package.json`
- Test: `test/cli.test.ts`, `test/public-api.test.ts`

**Interfaces:**

- CLI: `paid-call-ledger status --ledger <dir>`, `verify`, `expire`, and evidence-backed `reconcile` variants.
- Public exports contain supported types/classes only; internal file primitives remain unexported.

- [ ] Write failing CLI tests for deterministic JSON, help, invalid arguments, integrity failure line/exit code, expiry report, and manual reconciliation validation.
- [ ] Implement dependency-free argument parsing with Zod validation, structured stderr errors, and conventional exit codes.
- [ ] Write failing package tests that import built ESM and verify declarations/exports/bin entry.
- [ ] Configure build output, exports, files, bin, Node engine, and source maps; implement deliberate public exports.
- [ ] Run `npm run build && npm test -- test/cli.test.ts test/public-api.test.ts`; expect pass.
- [ ] Commit with `feat: add ledger CLI and public package API`.

### Task 6: Acceptance suite, documentation, and CI

**Files:**

- Create: `test/acceptance.test.ts`, `README.md`, `docs/design-decisions.md`, `LICENSE`, `.github/workflows/ci.yml`
- Modify: `package.json`

**Interfaces:**

- Produces complete user/operator documentation and Linux/Windows CI quality gates.

- [ ] Add one acceptance test per requested scenario, named after the six user-visible guarantees, running shared lookup/no-lookup cases where applicable.
- [ ] Run the acceptance file independently; expect all six pass.
- [ ] Write README sections for guarantees, non-guarantees, quick start, state model, cap revisions, reconciliation, retry risk, integrity/trust boundary, local-file operations, privacy, and measured replay-scaling guidance.
- [ ] Write `docs/design-decisions.md` summarizing alternatives, checkpoint recovery, lock limitations, money representation, expiry, and future snapshot/database/external anchoring work.
- [ ] Add MIT license and CI using current supported checkout/setup-node majors, Node 22, `npm ci`, formatting check, typecheck, test, build, and package dry-run on Linux and Windows.
- [ ] Run `npm run check`, `npm run build`, `npm pack --dry-run`, and the full suite; expect zero failures.
- [ ] Commit with `docs: document guarantees and add CI`.

### Task 7: Independent review and release readiness

**Files:**

- Modify: any files required by verified review findings

**Interfaces:**

- Produces a clean, reviewed branch and public GitHub repository named `paid-call-ledger`.

- [ ] Run `git diff --check`, full checks, build, package dry-run, and tests repeatedly enough to catch timing flakes.
- [ ] Dispatch a fresh GPT-6.2-Sol reviewer at high reasoning to audit the spec, implementation, tests, security, crash consistency, API, and README; require explicit coverage assessment.
- [ ] Reproduce each material finding, add a failing regression test where applicable, fix it, and rerun targeted/full verification.
- [ ] Ask the same reviewer to re-review the fixes and return explicit approval or remaining gaps.
- [ ] Inspect the final diff/status for secrets, generated artifacts, unrelated files, dependency violations, and documentation mismatches.
- [ ] Create the public GitHub repository `paid-call-ledger`, add the remote, push `main`, and verify repository visibility and CI status.
- [ ] Record the repository URL, commit SHA, test counts, CI result, review disposition, and any honest residual limitations in the handoff.
