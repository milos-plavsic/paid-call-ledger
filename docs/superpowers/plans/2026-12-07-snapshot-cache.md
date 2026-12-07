# Ledger Snapshot Cache Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Reduce derived-state replay cost without weakening the append-only log’s integrity guarantees.

**Architecture:** `snapshot.json` is a disposable, atomically replaced cache containing a schema version, covered sequence/hash, serialized `LedgerState`, and an HMAC using a secret outside the ledger directory. The log remains authoritative: every read validates the complete event/hash chain, then applies only the suffix after a valid snapshot; invalid, stale, or unauthenticated snapshots are ignored. Writes publish the snapshot only after the durable log/checkpoint transaction has committed.

**Tech Stack:** Node 22+, TypeScript strict ESM, Zod, Vitest, existing FileLedgerStore JSONL/checkpoint/intent protocol.

**Spec:** `docs/superpowers/specs/2026-12-03-paid-call-ledger-design.md`

## Global Constraints

- No runtime dependency beyond Zod.
- Snapshot corruption or a missing integrity key must never alter financial state or hide log tampering.
- Full verification remains able to detect edits, insertion, and deletion by line.
- SQL storage remains transactional and does not depend on the file snapshot.

## Review Focus

- Missing, malformed, stale, or tampered snapshot falls back to authoritative replay.
- Snapshot whose anchor disagrees with the validated log is ignored, not trusted.
- Crash before/after snapshot publication never creates a partially committed ledger state.
- Snapshot serialization preserves bigint amounts, Maps, optional fields, and policy/evidence data.
- `verify` still validates the complete log rather than trusting the cache.

### Task 1: Snapshot serialization and replay-from-state

**Files:** Create `src/store/snapshot.ts`; modify `src/domain/replay.ts`; test `test/snapshot.test.ts`.

- [x] Add strict Zod schemas and encode/decode helpers for all `LedgerState` fields, including bigint amounts as decimal strings and Map entries as arrays.
- [x] Add `replayEventsFrom(state, events)` for applying a validated suffix without replaying the prefix.
- [x] Test round-trip equality, malformed snapshots, and suffix replay.

### Task 2: File store integration

**Files:** Modify `src/store/file-store.ts`; test `test/file-store.test.ts`.

- [x] Atomically write `snapshot.json` after checkpoint/intent completion; tolerate absent or invalid cache.
- [x] Validate the complete log chain, anchor a snapshot to the matching event hash, and replay only its suffix for normal reads.
- [x] Keep `verify` on full replay and preserve existing crash recovery semantics.
- [x] Test creation, stale snapshots, tampered snapshots, and crash-boundary behavior.

### Task 3: Documentation and verification

**Files:** Modify `README.md`, `docs/design-decisions.md`, CI if needed.

- [x] Replace future-only wording with implemented behavior and explain the cache trust boundary and benchmark threshold.
- [x] Run formatting, typecheck, full tests, package dry-run, and both Node CI versions.

### Task 4: Independent review

- [ ] Obtain an independent Luna extra-high review against the complete original specification and production integration.
