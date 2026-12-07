# Design decisions

## Event-sourced JSONL over mutable state plus audit

The log is both the durable source of truth and the audit history. Rebuilding state is slower than reading a mutable projection, but it avoids an atomic consistency problem between two financially meaningful files. `snapshot.json` is an explicitly disposable cache anchored to a log hash; it can accelerate state reconstruction without becoming a second financial truth.

## Checkpoint without two sources of financial truth

`head.json` stores only the last acknowledged sequence and hash. The log remains authoritative. Before writing a batch, `append.json` durably records its prior checkpoint and exact hashed events. Recovery accepts only a byte prefix of that intended batch and replays the whole batch, so a crash after one newline cannot commit half of an authorization-plus-reservation transaction. The intent is transient write-ahead metadata, not a second financial projection.

For an unrelated partial tail, recovery writes `recovery.json` with the checkpoint anchor and exact recovery event before truncating and appending. A crash between any writes resumes the same intent only when the suffix is still the quarantined byte sequence or an interrupted byte prefix of that recovery event. Changed, shorter, divergent, or unframed data fails closed; read-only operations never repair it.

An append or recovery intent that survives while either `ledger.jsonl` or `head.json` is missing is corruption. Mutation checks for those intents before genesis creation, so it cannot erase crash evidence by silently creating a new empty ledger.

This detects final-line deletion, which a bare hash chain cannot detect. It does not stop an attacker who can rewrite both files and recompute hashes; external signed anchoring is the stronger deployment option.

## Local lock and its boundary

Node 22 has no portable built-in advisory file-lock API suitable for this constraint set, and runtime dependencies are limited to Zod. The implementation therefore writes a unique synced owner-metadata staging file and publishes it as the canonical lock with an exclusive hard link. Unlike rename, link creation fails when any canonical path already exists, including an empty path on POSIX. The staging link remains available until post-publication ownership verification finishes. Any failure before the caller receives the lock re-reads ownership with bounded sharing-violation retries and retires the canonical path only when its token still matches; a successor is never unlinked on mismatch. Release uses one shared in-flight promise for concurrent callers, clears a rejected attempt so the owner can retry, and the file store keeps retrying transient sharing violations rather than dropping a live-owned lock.

Owner retirement is phase-aware. Once the canonical path is atomically moved, retry state retains that unique tombstone and resumes verification/removal there; it never restarts by interpreting the now-missing canonical path as corruption. Failed acquisition rollback uses the same identity-fenced phases and keeps retrying transient sharing violations before returning the original publication error. Staging-file cleanup is advisory and runs outside the successful acquisition critical path.

Stale reclamation requires age plus demonstrably absent local PID. Reapers serialize through an immutable generation chain tied to the stale canonical token. Each generation is fully written and synced in a unique staging file, then hard-linked into one deterministic exclusive slot; a dead generation can gain one successor but is never removed or overwritten. Each claim attempt uses a fresh random reaper token. Once that generation publishes a relinquishment record, a later outer retry cannot mistake it for its own live claim and re-enter it while a successor exists. The chain remains until after that canonical token is retired, eliminating empty-publication and remove/recreate ABA windows. A directory-sync failure after an immutable generation link is visible does not abort that generation: losing the advisory link on a crash is safe because the stale canonical owner remains. The winning generation revalidates the canonical token and liveness before atomically moving it to a unique tombstone. Windows sharing violations receive bounded, token-revalidated retries. If a reaper aborts before moving the canonical file, it atomically publishes an immutable relinquishment record so a successor generation can proceed even while that process remains alive. Ambiguous metadata fails closed.

Acquisition uses one monotonic deadline across contention, stale recovery, sharing-violation retries, and jitter. Waits are clamped to the remaining budget, and no new publication attempt starts after the deadline. This makes timeout a bound on acquiring the lock; already-started cleanup may still finish afterward to preserve filesystem safety.

This is deliberately single-host. A database transaction/advisory lock is the appropriate replacement for containers with unrelated PID namespaces, network filesystems, or multiple machines.

Crash consistency here means worker/application process crashes after the operating system acknowledges writes. It is not a portable sudden-power-loss guarantee: Node cannot portably sync a newly created directory entry in every parent, and Windows may reject directory syncs. Power-loss-sensitive deployments must pre-provision and persist the ledger directory on a validated filesystem/storage stack or use a store with an explicit durability contract.

## Conservative dispatch boundary

The ledger records `DISPATCHED` immediately before invoking the adapter. A crash between those operations may mark a request as possibly sent even when it was not. That false-positive uncertainty is safer than a false “not sent” claim. Reconciliation may later prove `not_sent`.

Automatic provider lookup requires `INCONCLUSIVE`, never merely `DISPATCHED`. The dispatch event records its local owner PID, and a `process_handover` transition fails closed unless that PID is demonstrably absent. The handover can strengthen an existing timeout/transport `INCONCLUSIVE` state after its owner exits. An operator `not_sent` decision after dispatch requires that fenced handover as well; transport evidence observed while the dispatch owner remains live cannot release exposure because the adapter may still send later. Provider adapters must treat a lookup `not_sent` result as an authoritative terminal verdict for that attempt key, not a transient absence observation.

Read-only inspection does not acquire or create a lock. It double-reads the checkpoint and intent generations around the log read, retries an active writer, and accepts only a stable snapshot. Atomic metadata replacement and inspection retry transient Windows sharing violations for a bounded interval. Physical log lines must equal the canonical UTF-8 JSON encoding of their validated event, rejecting duplicate keys and invalid byte sequences before hash acceptance.

## Money and totals

Inputs use integer micro-units because JSON and provider adapters commonly expose numbers and floating-point currency comparison is unsafe. Each input must be a non-negative safe integer. Totals convert to `bigint` before arithmetic and render as decimal strings in JSON. If sub-micro pricing or larger individual values become necessary, a new schema version should move amounts to canonical decimal strings.

## Expiry is an event, not a clock illusion

Only undispatched reservations expire. A deadline makes a reservation eligible, but exposure is released only by a recorded `reservation_expired` event. New reservations materialize due expiries in their locked transaction; dispatch at or after the deadline expires and refuses. Possibly sent calls remain charged until evidence resolves them.

## Reconciliation separates evidence from decisions

An aggregate report may inform an operator but cannot prove one request. Provider responses and lookups can support measured settlement; `not_sent` requires lookup proof or explicit non-aggregate operator evidence. Every resolution records the source, actor, evidence IDs, rationale, and cost. `provider_response` is a separate source because an immediate adapter result is neither late, lookup-derived, nor an operator action.

Provider call and lookup results cross strict discriminated-union schemas. Lookup evidence records the provider verdict, is bound to one attempt and its unique provider/account/key tuple, and uses a stable content-derived identifier. Automatic terminal reconciliation appends the evidence and resolution in one locked batch, making repeated lookup delivery idempotent.

## Explicit cap revisions

Reservations have no implicit cap-selection default. `exact` refuses when the revision changed while waiting; `latest` explicitly adopts the policy observed inside the lock. This prevents configuration races from silently changing authorization.

## Shared production storage and AideLabs boundary

The JSONL store remains the auditable reference implementation for a single host. AideLabs runs separate API and worker processes and already owns a PostgreSQL pool, so `SqlLedgerStore` stores the same immutable event stream in PostgreSQL and receives the host's transaction callback. `SELECT ... FOR UPDATE` on one ledger head serializes cap checks and appends; the ledger does not create a second pool or add `pg` as a runtime dependency. The migration keeps event payloads in JSONB and retains sequence, previous hash, event hash, and a checkpoint head for verification. The Aide adapter requires versioned token pricing and refuses missing usage or currency mismatches as inconclusive.

Zod is intentionally not shared across package boundaries: the ledger validates with Zod 4, while Aide currently uses Zod 3. Plain typed values cross the boundary, avoiding schema-instance/version coupling.

## Replay growth

The file store now persists a schema-versioned snapshot containing derived state, covered sequence, covered hash, a state digest, and an HMAC keyed by a secret outside the ledger directory. Reads validate the complete event/hash chain, verify the HMAC, snapshot anchor, and digest, and apply only the suffix after the snapshot; malformed or mismatched snapshots fall back to full replay. Without the external key, the cache is ignored. `verify` never trusts the cache. Replay still matters operationally when verification/restart latency approaches the service's startup or request budget (as a practical trigger, sustained logs above roughly 100k events or hundreds of MB should be benchmarked). At that point, schedule snapshot refreshes in a background maintenance process and add read projections or SQL snapshots, while retaining the full append-only history.

## What more time would buy

- Property-based/state-machine testing across longer random transition and crash sequences.
- Performance benchmarks and background snapshot scheduling.
- Read-only SQL snapshots and benchmarked snapshot acceleration for very large ledgers.
- Periodic signed head anchoring and key-rotation guidance.
- Provider-specific adapters and billing-report importers, kept outside the core package.
- Broader filesystem fault injection on Linux and Windows CI hosts.
