# paid-call-ledger

`paid-call-ledger` is a small Node.js library for making paid model-API calls accountable. It reserves estimated cost before dispatch, settles measured usage afterward, blocks accidental duplicate dispatch, preserves uncertain outcomes, and writes every durable decision to a hash-chained JSONL log.

It is intentionally conservative: a lost response is still a possible charge.

## Guarantees

Within one correctly protected local ledger directory on one host:

- A reservation is durably recorded before the provider adapter is invoked.
- Per-run and per-day caps are checked in the same local transaction that records the reservation. Day boundaries use the configured IANA timezone, defaulting to `UTC`.
- A logical key cannot be dispatched again while its attempt is active, charged, or inconclusive.
- A timeout, crash, dropped connection, or ambiguous transport failure does not become a free retry. Its reserved amount keeps counting.
- A late response settles the original attempt using measured usage. Identical settlement is idempotent; conflicting settlement is rejected.
- Automatic lookup is used only when an adapter exposes it and its provider/account identity matches the recorded attempt.
- Manual reconciliation requires recorded evidence, an actor, a rationale, and an explicit outcome.
- Only an undispatched `RESERVED` attempt can expire. Expiry is an audit event.
- Every event is schema-validated and SHA-256 hash-chained. `verify` reports the first damaged physical or expected line for ordinary edits, insertions, and deletions, including final-line deletion.
- A cap revision that changes while a caller waits is either explicitly adopted with `{ mode: "latest" }` or rejected with `{ mode: "exact", revision }`.

## What it does not guarantee

- It cannot provide exactly-once execution at an external provider that offers neither idempotency nor request lookup.
- The local handover fence is process-based: `process_handover` is refused while the recorded dispatch PID is alive. It cannot cover a provider send delegated to an unrelated external process, a different PID namespace, or another machine.
- It cannot determine whether an unobservable call was charged from an aggregate usage report. That report is evidence, not proof about one request.
- “Never pays twice” is the default dispatch rule, not a claim after an operator explicitly records `acceptPossibleDoubleCharge: true` and authorizes another attempt.
- A local hash chain is tamper-evident, not tamper-proof. Someone who can rewrite both `ledger.jsonl` and `head.json` and recompute hashes can forge history.
- It does not coordinate multiple machines, network filesystems, unrelated PID namespaces, or distributed workers. Use a transactional database-backed store for that.
- Pre-call caps bound accepted estimates. Measured provider usage may exceed an estimate; settlement records that truth and status reports the over-cap condition.
- Crash recovery covers process termination after the local filesystem has acknowledged the writes. It does not claim portable sudden-power-loss durability: Node cannot portably persist a newly created directory's parent entry, and Windows may not permit directory `fsync`.
- It is not a billing system, invoice reconciler, currency converter, credential store, or provider SDK.

## Requirements and installation

- Node.js 22–24 (the package declares `>=22 <25`)
- ESM

```sh
git clone https://github.com/milos-plavsic/paid-call-ledger.git
cd paid-call-ledger
npm ci
npm run build
```

The repository is currently the source of truth; publishing to npm is not part of this delivery. Consumers can also install a tarball produced by `npm pack`.

`LedgerStore` is the persistence boundary. `FileLedgerStore` is the local single-host implementation; `SqlLedgerStore` is an optional PostgreSQL implementation that accepts a transaction callback. Other storage systems can implement the same interface. Store-specific connection management remains outside the domain layer.

The priced-provider boundary is `executePricedProviderCall`: a versioned `ModelPricingTable` prices uncached input, output, cache reads, and named cache-write usage types. Each usage type can define rates by context-length tier. Exact per-million-token charges across all reported usage types are summed first and rounded up once to the next micro-unit for the complete call. Usage dimensions not covered by the selected table, missing required usage, and unknown pricing remain `INCONCLUSIVE`; they are never treated as zero-cost success.

## Quick start

```ts
import {
  FileLedgerStore,
  PaidCallLedger,
  executePaidCall,
  type ProviderAdapter,
} from "paid-call-ledger";

const store = new FileLedgerStore({ directory: "./var/model-costs" });
const ledger = new PaidCallLedger({ store });

await ledger.initialize({ ledgerId: "platform-production", currency: "USD" });
await ledger.configurePolicy({
  runCapMicros: 2_000_000,
  dayCapMicros: 50_000_000,
  reservationTtlMs: 5 * 60_000,
  dayCapTimezone: "UTC",
});

declare const adapter: ProviderAdapter<{ prompt: string }, { text: string }>;

const result = await executePaidCall({
  ledger,
  adapter,
  logicalKey: "summarize:invoice:42:v1",
  runId: "nightly-2026-12-03",
  request: { prompt: "Summarize invoice 42" },
  estimatedCostMicros: 1_200,
  policy: { mode: "exact", revision: 1 },
  timeoutMs: 30_000,
});
```

Costs are non-negative integer micro-units. One ledger has one configured three-letter currency code. Individual inputs must fit JavaScript's safe-integer range; aggregate arithmetic uses `bigint`, and JSON status renders totals as decimal strings.

## State model

```text
RESERVED ── dispatch ──> DISPATCHED ── response ──> SETTLED
    │                         │                         ├─ settled_measured
    └─ expiry ──> EXPIRED    └─ uncertain ──> INCONCLUSIVE
                                                  │
                                                  └─ reconcile ──> SETTLED
```

`RESERVED`, `DISPATCHED`, and `INCONCLUSIVE` count at reserved cost. `settled_measured` counts measured cost, `settled_assumed` counts reserved cost, and `not_sent`/`EXPIRED` count zero.

Wall-clock passage makes a reservation expiry-eligible but does not silently rewrite history. `expire` appends the release event. A new reservation first materializes eligible expiries under the lock. Dispatch after the deadline appends expiry and is refused. `DISPATCHED` and `INCONCLUSIVE` attempts never expire.

## Idempotency and retries

Use a stable `logicalKey` for the business operation, not a random request ID. It must remain the same across process restarts and handovers.

A charged or inconclusive logical key remains blocked. `not_sent` and `EXPIRED` are safe zero-charge outcomes and permit the next numbered attempt. If an operator chooses to retry an unresolved attempt, use `authorizeAndReserveRetry`; it atomically records the evidence, actor/rationale, explicit double-charge acceptance, and the next reservation. The old attempt continues counting until separately reconciled.

Low-level `reserve` callers must provide a provider ID, a non-secret account scope, and an attempt-specific lookup key. The high-level executor creates a new attempt token and asks the adapter to derive that key.
The `(providerId, accountScope, lookupKey)` tuple is unique for the lifetime of a ledger, so reconciliation evidence cannot alias two attempts.

## Reconciliation

Evidence priority is:

1. An immediate or late provider response with measured usage.
2. A provider lookup, when the adapter supports lookup by the recorded attempt key.
3. An aggregate usage report, which can bound cost but cannot attribute one call.
4. An operator attestation and decision.

`reconcileWith` checks the adapter's provider and account scope before lookup and strictly validates the result. Automatic lookup is allowed only for an `INCONCLUSIVE` attempt. After a killed-worker handover, first record `process_handover` with `markInconclusive`; the file store refuses that transition unless the PID recorded at dispatch is absent. A measured lookup resolves to `settled_measured`; authoritative proof of no send resolves to `not_sent`; pending/unknown evidence remains unresolved. An adapter's `not_sent` lookup verdict must be terminal for that lookup key, not a momentary “not found” snapshot. Lookup evidence uses a stable content-derived ID, and evidence plus a terminal resolution are appended in one locked batch, so sequential and concurrent retries are idempotent. An adapter without lookup returns `manual_required`.

For manual work, call `recordEvidence` and then `resolve`, or use the CLI. Valid outcomes are:

- `settled_measured`: matching attempt-specific usage evidence is required.
- `settled_assumed`: an operator conservatively charges exactly the reserved amount.
- `not_sent`: provider lookup proof or an operator decision backed by non-aggregate transport/attestation evidence is required. After dispatch, an operator may release exposure only after a PID-fenced `process_handover`; a timeout reported by a still-live worker is not a terminal no-send proof. Use `settled_assumed` or explicit possible-double-charge retry authorization while that worker can still send.

Raw prompts, responses, API keys, and arbitrary provider payloads are not persisted. Evidence stores references, redacted metadata, and SHA-256 digests; protecting the referenced evidence remains the operator's responsibility.

## CLI

```sh
paid-call-ledger status --ledger ./var/model-costs
paid-call-ledger verify --ledger ./var/model-costs
paid-call-ledger expire --ledger ./var/model-costs
paid-call-ledger reconcile --ledger ./var/model-costs \
  --attempt-id att_123 \
  --outcome settled_assumed \
  --actor operator:alice \
  --rationale "Aggregate report cannot attribute this call; assume charged" \
  --evidence-kind aggregate_usage \
  --evidence-reference billing-report:2026-12-03T10 \
  --evidence-digest 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

Output is JSON. Exit code `0` means success, `1` means a domain/operation error, `2` means invalid CLI usage, and `3` means integrity verification failed. Automatic reconciliation stays in the library because provider adapters and credentials are application-owned; the bundled CLI is the dependency-free manual baseline.

## Files, durability, and recovery

The ledger directory contains:

- `ledger.jsonl`: authoritative immutable event history.
- `head.json`: trusted last acknowledged sequence/hash, used to detect final-line deletion.
- `snapshot.json`: disposable HMAC-protected derived-state cache anchored to a sequence/hash; it is never authoritative. It is used only when `snapshotIntegrityKey` is supplied from outside the ledger directory.
- `append.json`: temporary write-ahead intent that makes a multi-event append one recoverable batch.
- `.ledger.lock`: owner-metadata file, published exclusively with a hard link.
- `.ledger.lock.stage-*`: temporary owner-metadata files. A crash before publication may leave one behind; it is ignored by normal operation.
- `recovery.json`: temporary durable intent while partial-tail recovery is in progress.
- `quarantine/`: incomplete crash-tail bytes preserved during recovery.

Append order is durable batch intent → log write/sync → temporary checkpoint write/sync → atomic checkpoint rename → intent removal, with directory syncs where supported. A disposable `snapshot.json` cache is then atomically refreshed from the committed state. Recovery accepts only a suffix matching the exact intended batch, then replays the entire batch; it never commits a newline-aligned prefix. An incomplete suffix without an append intent is quarantined, then a durable recovery intent records the exact hash-chained `storage_recovered` event before truncation. A resumed recovery accepts only the quarantined bytes or a byte prefix of its exact recovery event; changed bytes fail closed. After a crash at any later boundary, the next mutating operation resumes that intent.

Here, “durable” means recoverable after an application/worker process crash once the operating system has acknowledged the writes. Power-loss guarantees depend on the filesystem, mount/cache configuration, storage hardware, and platform support for syncing directories. If sudden-power-loss durability is required, provision the ledger directory ahead of use on a tested local journaling filesystem, ensure its parent entry is persisted by deployment, and validate the complete storage stack with fault testing; otherwise use a transactional store with documented durability guarantees.

`status` and `verify` are lock-free, read-only inspections: they never create or repair storage. They double-read checkpoint and intent generations and retry during an active mutation, so the returned view is internally coherent; status returns the last checkpointed state while an append is in progress. Verification checks the physical checkpointed log before reporting a generic pending intent, so damage still names its actual line. An intent without its log/checkpoint is corruption, not an empty ledger. Windows sharing violations during atomic replacement and inspection receive bounded retries. Log lines must use the library's canonical UTF-8 JSON encoding, which makes duplicate properties and invalid UTF-8 integrity failures rather than parser-dependent interpretations. Divergence at or before the checkpoint fails closed.

Store the directory on a protected local filesystem. Back up `ledger.jsonl`, `head.json`, any present intent file, and `snapshot.json` together; the snapshot is optional and can be rebuilt. Do not put it on NFS/SMB or share it between machines. A lock left by a crashed process is reported as stale; after confirming that no process is writing to the ledger, remove `.ledger.lock` manually before retrying. Malformed lock ownership and uncertain PID liveness fail closed.

For stronger tamper evidence, periodically sign and publish the head hash to an independent append-only audit system or immutable object store.

## Replay and scaling

Each mutation currently replays the log while holding the local lock, so work is O(number of events). There is no honest universal “too many lines” threshold: event size, storage latency, hardware, antivirus behavior, and call rate dominate. Benchmark the actual deployment and watch pre-call lock/replay latency. Sustained p95 latency above the application's reservation budget, or startup scans that affect recovery objectives, is the signal to change storage.

The file store now uses `snapshot.json` as a disposable cache containing derived state, schema version, covered sequence, covered head hash, a state digest, and an HMAC. Reads still validate the complete log/hash chain, accept the cache only when its HMAC, state digest, and event anchor match, and replay the suffix; malformed, stale, or tampered caches fall back to full replay. Without an out-of-directory `snapshotIntegrityKey`, the cache is ignored. `verify` always performs full replay. When logs grow beyond roughly 100k events or hundreds of MB, benchmark snapshot refresh and suffix replay; larger deployments can add background snapshot scheduling or SQL read projections without replacing the immutable log. Multi-host use should instead implement `LedgerStore` with transactional database locking and externally anchored head hashes.

## Development

```sh
npm ci
npm run check
npm pack --dry-run
```

Tests use deterministic simulated providers only; no real model API calls are made. CI runs Node 22 and 24 on Linux and Windows.

See [design decisions](docs/design-decisions.md) for the trade-offs behind the implementation and [the detailed design](docs/superpowers/specs/2026-12-03-paid-call-ledger-design.md) for failure semantics.

## License

MIT
