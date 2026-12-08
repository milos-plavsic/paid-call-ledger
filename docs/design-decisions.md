# Design note

## Scope and boundaries

This package accounts for paid provider calls. It reserves an estimate before dispatch, settles from measured usage, and retains the reservation when the outcome is uncertain. It is host-neutral: provider SDKs, credentials, request identity, worker orchestration, and application-specific adapters belong to the caller.

The public `LedgerStore` interface is the persistence boundary. The ledger owns policy, state transitions, accounting, and event validation; a store owns transaction serialization and durable event storage. `FileLedgerStore` is the single-host reference implementation. Other transactional stores can implement the same interface without changing the domain model.

## Accounting and pricing

Money is represented as non-negative integer micro-units in one configured currency per ledger. Calculations use `bigint` for totals. Exact per-million-token numerators across all usage categories are summed before applying one ceiling operation to the complete call, avoiding per-category rounding.

A pricing revision identifies a provider/model/currency combination and defines rate schedules for:

- uncached input tokens;
- output tokens;
- cache-read tokens;
- one or more named cache-write usage types.

Each schedule can be flat or tiered by context length. Tier limits are strictly increasing upper bounds, with a final unbounded rate. A tiered schedule requires measured context length. Usage is validated strictly: unknown usage fields, unconfigured cache-read or cache-write types, missing required counts, or an uncovered context length make pricing fail. The executor records the paid call as `INCONCLUSIVE`; unsupported usage is never silently priced at zero.

Per-run caps and per-day caps are checked in the same store transaction that appends a reservation. The day boundary uses the configured timezone in the current cap policy, defaulting to `UTC`. A policy revision records changes to caps, reservation TTL, or timezone. Existing reservation timestamps are evaluated using the timezone in the current policy.

Reservations count at estimated cost until expiry or resolution. Measured settlements replace the estimate with actual cost, even if this exceeds a cap. Uncertain outcomes continue to count at the reserved amount. Cap enforcement limits accepted estimates; it cannot prevent a provider from charging more than estimated.

## State and dispatch

The normal lifecycle is:

```text
RESERVED -> DISPATCHED -> SETTLED
    |             |          settled_measured
    |             |          settled_assumed
    |             |          not_sent
    |             v
    |        INCONCLUSIVE -> SETTLED
    v
  EXPIRED
```

The executor appends `DISPATCHED` before invoking the provider. A crash between that event and the network send is therefore treated conservatively as possibly sent. Only an undispatched reservation can expire. A timeout, lost response, or worker exit does not prove that the provider did not charge.

A caller supplies a stable `logicalKey` for the business operation. Active, charged, and inconclusive attempts block another dispatch by default. A retry of an inconclusive attempt requires an explicit, recorded acceptance of possible double charging.

## Reconciliation

Evidence and decisions are separate. Provider responses and attempt-specific lookups can support measured settlement. Aggregate usage reports can inform an operator but cannot attribute a charge to one request. Manual decisions record an actor, rationale, evidence references, and one explicit outcome: `settled_measured`, `settled_assumed`, or `not_sent`.

A measured settlement requires measured cost. An assumed settlement charges the reserved amount. A `not_sent` decision releases the reservation only when supported by authoritative evidence and, after dispatch, a completed local process handover. Unknown or incomplete evidence leaves the attempt inconclusive.

## Event history and file storage

Every state change is a schema-validated event in an append-only JSONL history. Events are SHA-256 hash-chained. A separate head checkpoint detects ordinary final-line deletion; it is not a second source of financial state. A write-ahead append intent allows an interrupted multi-event append to be replayed as a whole. Partial uncommitted tails are quarantined during a later mutation. Read-only inspection never repairs storage.

The file store uses one simple local lock. It writes owner metadata to a unique staging file and publishes the lock with exclusive hard-link creation. Contenders wait for a live owner or time out. If the recorded PID is no longer running, acquisition fails with `LOCK_STALE`; an operator must confirm that no writer remains and remove the stale lock. Automatic stale-lock reclamation is intentionally omitted to keep this reference implementation small and reviewable.

This lock is for cooperating processes on one host and a local filesystem. It is not a distributed lock and is not suitable for NFS/SMB or unrelated PID namespaces. A different deployment can supply a transactional `LedgerStore`.

The file store's durability claim is limited to application/worker process crashes after the operating system acknowledges writes. It does not promise portable sudden-power-loss durability. A local hash chain is tamper-evident, not proof against an attacker who can rewrite both the log and checkpoint.

## Deliberate limits

The package does not provide exactly-once execution at an external provider, provider credentials, application-specific business identity, invoice reconciliation, currency conversion, or a distributed coordination protocol. Those concerns remain outside the library boundary. The design prioritizes understandable accounting behavior and a small persistence contract over additional edge-case machinery.
