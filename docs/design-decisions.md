# Design decisions

## Event-sourced JSONL over mutable state plus audit

The log is both the durable source of truth and the audit history. Rebuilding state is slower than reading a mutable projection, but it avoids an atomic consistency problem between two financially meaningful files. A future snapshot is explicitly a disposable cache anchored to a log hash.

## Checkpoint without two sources of financial truth

`head.json` stores only the last acknowledged sequence and hash. The log remains authoritative. The append protocol syncs the log first and publishes the checkpoint second. Recovery syncs and rolls a complete valid suffix forward. For a partial unacknowledged batch, it first writes a durable `recovery.json` intent containing the checkpoint anchor and exact recovery event, then truncates and appends. A crash between any of those writes resumes the same intent; read-only operations never repair it. A shorter or divergent log is never repaired automatically.

This detects final-line deletion, which a bare hash chain cannot detect. It does not stop an attacker who can rewrite both files and recompute hashes; external signed anchoring is the stronger deployment option.

## Local lock and its boundary

Node 22 has no portable built-in advisory file-lock API suitable for this constraint set, and runtime dependencies are limited to Zod. The implementation therefore writes a unique synced owner-metadata staging file and publishes it as the canonical lock with an exclusive hard link. Unlike rename, link creation fails when any canonical path already exists, including an empty path on POSIX. Stale reclamation requires age plus demonstrably absent local PID and uses a token-specific reaper marker. Ambiguous metadata fails closed. Transient Windows sharing violations receive bounded, ownership-revalidated retries.

This is deliberately single-host. A database transaction/advisory lock is the appropriate replacement for containers with unrelated PID namespaces, network filesystems, or multiple machines.

## Conservative dispatch boundary

The ledger records `DISPATCHED` immediately before invoking the adapter. A crash between those operations may mark a request as possibly sent even when it was not. That false-positive uncertainty is safer than a false “not sent” claim. Reconciliation may later prove `not_sent`.

## Money and totals

Inputs use integer micro-units because JSON and provider adapters commonly expose numbers and floating-point currency comparison is unsafe. Each input must be a non-negative safe integer. Totals convert to `bigint` before arithmetic and render as decimal strings in JSON. If sub-micro pricing or larger individual values become necessary, a new schema version should move amounts to canonical decimal strings.

## Expiry is an event, not a clock illusion

Only undispatched reservations expire. A deadline makes a reservation eligible, but exposure is released only by a recorded `reservation_expired` event. New reservations materialize due expiries in their locked transaction; dispatch at or after the deadline expires and refuses. Possibly sent calls remain charged until evidence resolves them.

## Reconciliation separates evidence from decisions

An aggregate report may inform an operator but cannot prove one request. Provider responses and lookups can support measured settlement; `not_sent` requires lookup proof or explicit non-aggregate operator evidence. Every resolution records the source, actor, evidence IDs, rationale, and cost. `provider_response` is a separate source because an immediate adapter result is neither late, lookup-derived, nor an operator action.

Provider call and lookup results cross strict discriminated-union schemas. Lookup evidence records the provider verdict, is bound to one attempt and its unique provider/account/key tuple, and uses a stable content-derived identifier. Automatic terminal reconciliation appends the evidence and resolution in one locked batch, making repeated lookup delivery idempotent.

## Explicit cap revisions

Reservations have no implicit cap-selection default. `exact` refuses when the revision changed while waiting; `latest` explicitly adopts the policy observed inside the lock. This prevents configuration races from silently changing authorization.

## What more time would buy

- Property-based/state-machine testing across longer random transition and crash sequences.
- Performance benchmarks and a validated snapshot cache.
- A transactional SQL store for multi-host platform use.
- Periodic signed head anchoring and key-rotation guidance.
- Provider-specific adapters and billing-report importers, kept outside the core package.
- Broader filesystem fault injection on Linux and Windows CI hosts.
