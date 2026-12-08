# Paid Call Ledger Design

## Intent

Build a small TypeScript library that makes paid model-provider calls financially accountable. It must reject unaffordable calls before dispatch, settle reservations from measured provider usage, prevent accidental duplicate payment across processes and restarts, preserve uncertainty when a response is lost, and maintain an auditable tamper-evident history.

The first target is a single host using local files. The design favors correctness, explicit uncertainty, and inspectability over throughput. It is intended to be credible enough for later platform adoption without pretending that a local JSONL file is a distributed ledger or a security boundary.

## Goals

- Atomically enforce per-run and per-day caps across cooperating local processes, with a configurable timezone (UTC by default).
- Make the idempotency key identify one logical call across restarts and worker handovers.
- Represent an uncertain provider charge as `INCONCLUSIVE`, never as failure or permission to retry.
- Support automatic provider lookup when available and evidence-backed manual reconciliation when it is not.
- Resolve calls as `settled_measured`, `settled_assumed`, or `not_sent`, recording the actor, evidence, rationale, and time.
- Expire abandoned, undispatched reservations and log the expiry without releasing possibly dispatched calls.
- Detect and locate edits, insertions, and deletions in the JSONL history, including deletion of its final line.
- Provide a typed library, storage interface, file implementation, simulated providers, CLI, automated tests, and CI.

## Non-goals

- Distributed or network-filesystem coordination.
- Exactly-once execution at the provider. The ledger provides at-most-one dispatch by default for a logical key; an operator may explicitly accept possible duplicate charging.
- Proving whether a provider charged an unobservable request when it offers no request lookup.
- Cryptographic authenticity against an attacker who can rewrite both the log and checkpoint.
- Real provider integrations, currency conversion, invoices, billing-report ingestion pipelines, or a database implementation.
- High-volume optimization, compaction, multi-host consensus, or remote durability.

## Anti-goals

- Silently turning uncertainty into zero cost.
- Treating a timeout or dropped connection as a safe retry.
- Using floating-point values for money.
- Hiding cap-policy changes from callers that were waiting for the file lock.
- Adding dependencies to conceal a small amount of security-sensitive file-system code.

## Constraints

- Node.js 22, strict TypeScript, ESM only.
- Zod is the only runtime dependency.
- Vitest is the test runner; TypeScript, Vitest, and supporting build/lint packages are development dependencies.
- Local JSONL plus a local lock is the first storage implementation.
- No real model API calls.
- The work should fit a focused 3–4 day implementation.

## Approaches considered

### Selected: event-sourced JSONL with serialized transactions

Every durable change is a validated event. A cross-process lock serializes integrity checking, state replay, cap evaluation, and append. Derived state is rebuilt by replay. This directly supports auditability, makes crash recovery explainable, and avoids synchronizing a mutable state database with an audit trail.

The trade-off is linear replay and globally serialized writes. That is acceptable for the first local implementation and is documented as an operational limit rather than hidden behind premature caching.

### Rejected: mutable state plus audit JSONL

Reads would be faster, but every mutation would need an atomic protocol across two independently meaningful files. Recovery would have to choose between financial state and audit history. That complexity is poorly matched to a small correctness-focused library.

### Rejected: per-call files plus a global audit log

Per-key concurrency could improve, but caps still require a global transaction. Multi-file recovery, ordering, and verification would add failure modes without removing the main bottleneck.

## Domain model

### Identifiers and money

- `logicalKey` is a caller-supplied stable idempotency key and is globally unique within one ledger.
- `attemptId` is ledger-generated. Attempt 1 is the default and later attempts exist only after an explicit retry authorization.
- `runId` groups calls for a per-run cap.
- A reservation durably binds the attempt to a caller-supplied `providerId`, non-secret `accountScope`, and attempt-specific `lookupKey` before dispatch. The high-level executor obtains these from the selected adapter; the lookup key is not assumed to be the provider's response ID.
- All costs are non-negative integer micro-units (`costMicros`) within JavaScript's safe-integer range. The library is currency-neutral; a ledger configuration records one currency code and all estimates, caps, and measurements use that currency.
- Accounting converts individual amounts to `bigint` before addition and comparison, so many valid events cannot overflow a total. JSON status/CLI totals are canonical base-10 strings; typed library summaries expose `bigint` totals.
- Day caps use calendar days in the configured policy timezone, default `UTC`, derived from an injected clock for deterministic tests.

Integer micro-units avoid floating-point comparison errors and keep JSON interoperable. Supporting arbitrary precision or sub-micro pricing can be added later by changing the public amount representation to canonical decimal strings in a new schema version.

### Policy revisions

Cap policy is durable ledger state with a monotonically increasing revision and `runCapMicros`, `dayCapMicros`, and `reservationTtlMs`. Configuration changes append `policy_configured` events.

Every reservation chooses one explicit policy mode:

- `{ mode: "exact", revision }`: after acquiring the lock, refuse if the current revision differs.
- `{ mode: "latest" }`: explicitly re-evaluate using the policy current after acquiring the lock.

There is no implicit default. This makes a policy change while a caller waits either explicitly applied or explicitly refused.

### Attempt states

An attempt is derived from events and has these externally visible states:

```text
RESERVED -> DISPATCHED -> SETTLED
    |             |          outcome: settled_measured | settled_assumed | not_sent
    |             +-------> INCONCLUSIVE -> SETTLED
    +---------------------> EXPIRED
```

- `RESERVED` counts at its reserved cost. It means dispatch has not been recorded.
- `DISPATCHED` counts at its reserved cost while the provider call is in flight.
- `INCONCLUSIVE` counts at its reserved cost indefinitely. It does not expire.
- `SETTLED` counts at measured cost for `settled_measured`, reserved cost for `settled_assumed`, and zero for `not_sent`.
- `EXPIRED` counts zero and is valid only from `RESERVED` after its TTL.

Elapsed TTL makes a reservation eligible for expiry; passage of wall-clock time alone does not rewrite derived state or release exposure. The explicit `expire` operation appends the transition. Any new reservation first materializes all eligible expiries in the same locked transaction before checking caps, so stale reservations cannot unnecessarily block active work and every released amount has an audit event. Read-only status reports expiry-eligible reservations but does not mutate the ledger. `markDispatched` checks the deadline under the lock; when it is past due, it appends `reservation_expired` and refuses dispatch.

A provider-declared failure is represented by a resolution rather than a vague generic state: use `not_sent` only with evidence that no request left the process; use `settled_measured` when usage is known; otherwise use `INCONCLUSIVE`. A provider rejection known to have zero charge is recorded as `not_sent` with provider-response evidence.

### Dispatch boundary

The high-level executor reserves, durably records `call_dispatched`, and only then invokes the provider adapter. A crash between the dispatch event and the actual network send is intentionally conservative: the attempt is treated as possibly sent and becomes or remains inconclusive until reconciled as `not_sent` or charged. This unavoidable ambiguity is a documented limitation of an external side effect without a provider idempotency/lookup contract.

### Idempotency and explicit retry

Without explicit authorization, any active or charged resolved attempt for a `logicalKey` causes another reservation for that key to be refused. A proven `not_sent` resolution or `EXPIRED` reservation permits a new attempt for the same logical key without a possible-double-charge override because no provider charge can have occurred. Repeating a settle or late-response callback is idempotent only when its normalized resolution exactly matches the existing resolution; a conflicting second resolution is rejected and logged only through the surfaced error/observability hook, because appending an invalid state transition would corrupt the domain history.

An operator can append `retry_authorized` for an inconclusive attempt with actor, rationale, evidence references, and the explicit acknowledgement `acceptPossibleDoubleCharge: true`. The authorization is consumed exactly once by a new reservation transaction under the same logical key, producing the next attempt. The old attempt remains charged at its reserved amount until independently reconciled. Thus the ledger never claims the logical call was paid only once after the operator deliberately overrides that protection; instead it makes the exception conspicuous and auditable.

## Reconciliation and evidence

### Reconciler interface

The public reconciler accepts a provider adapter whose lookup capability is optional:

```ts
export interface Reconciler {
  readonly provider: string;
  lookup?(input: LookupInput): Promise<LookupResult>;
}
```

`LookupResult` is a discriminated union: measured usage, proven not sent, still pending, or unknown. A measured or not-sent lookup is validated and appended as a resolution transaction. Pending/unknown results may be recorded as evidence but do not release the reservation.

Reconciliation requires the adapter's `providerId` and `accountScope` to exactly match the values persisted on the attempt, then calls lookup with that attempt's `lookupKey`. This prevents a handover worker from querying the wrong provider account and prevents deliberate retries sharing one logical key from aliasing each other. Adapters without provider lookup still include the same identity on evidence and operator decisions. Secrets and credentials are never persisted.

Without `lookup`, reconciliation requires recorded evidence plus an explicit decision. The library and CLI reject a resolution that has no evidence reference, actor, or rationale. The library validates evidence compatibility rather than pretending to validate its real-world truth: `settled_measured` requires late-response/provider-lookup usage evidence with measured units; `settled_assumed` accepts an aggregate report or operator evidence and always charges the reservation; `not_sent` requires a provider lookup result or an explicit operator attestation citing evidence that the network call did not leave. After dispatch, an operator `not_sent` decision additionally requires a PID-fenced `process_handover`, preventing a still-live adapter from sending after exposure is released. An aggregate report alone can never justify `not_sent` or an exact measured settlement.

### Evidence priority and outcomes

Evidence records are immutable, typed, timestamped, and may include a redacted structured payload plus an external reference and SHA-256 digest. Raw prompts, responses, credentials, and arbitrary provider payloads are not stored by default.

1. A late response with provider usage automatically proposes `settled_measured` and wins if no resolution exists.
2. An aggregate usage report records its provider, UTC window, total cost, source/digest, and candidate attempts. It can bound or inform cost but cannot automatically prove or resolve one attempt.
3. An operator decision resolves the attempt, citing one or more evidence IDs.

Resolution events record `outcome`, `decidedBy` (`provider_response`, `late_response`, `provider_lookup`, or `operator`), `actor`, evidence IDs, rationale, and the applicable cost. `provider_response` distinguishes an immediate adapter result from a late result or later lookup without pretending an automated adapter is an operator. `settled_measured` requires measured usage; `settled_assumed` always uses the attempt's reserved cost; `not_sent` always uses zero.

## Cap accounting

Under the storage lock, replay derives all attempts and computes:

- Per-run exposure: sum of the effective costs of non-expired attempts for `runId`.
- Per-day exposure: sum for attempts whose reservation timestamp falls on the target calendar day in the policy timezone.

The candidate reservation fits only when both current exposure plus `estimatedCostMicros` are less than or equal to their caps. Because replay, checks, and append happen under one cross-process lock, two callers cannot both consume the same remaining allowance.

Settlement can exceed a cap because actual provider usage may exceed the estimate. Settlement is never rejected: the ledger records the truth and reports an over-cap condition in status. Future reservations remain blocked until their relevant exposure allows them. This is a guarantee about pre-call authorization, not a guarantee that providers cannot overrun estimates.

## Event log and integrity

### Event envelope

Each JSONL line is one strict-schema event containing at least:

- `schemaVersion`, `sequence`, `eventId`, `type`, `recordedAt`
- type-specific validated payload
- `previousHash`
- `hash`

The first line uses a fixed genesis previous hash. SHA-256 is computed over a deterministic UTF-8 JSON serialization of a fixed-order envelope excluding `hash`. Unknown fields and unsafe integers are rejected. Every event schema is versioned and validated with Zod during replay.

Verification streams physical lines and reports the first failing line with the reason. Sequence numbers let it identify insertion/deletion locations; hash recomputation detects edits; `previousHash` detects reordered or removed interior events.

### Head checkpoint and crash consistency

The checkpoint is not a second source of financial state. It contains only `schemaVersion`, `sequence`, and `headHash` for the last append acknowledged to a caller. The JSONL log remains authoritative.

An append transaction may contain a causally related batch (for example, due expiries followed by one reservation), while holding the lock, and performs:

1. Verify/replay the committed prefix and inspect any suffix.
2. Persist and sync a write-ahead intent containing the prior checkpoint and exact hashed batch.
3. Append the complete batch as newline-terminated events whose hashes chain in order, then `fsync` the log file.
4. Write the new checkpoint to a uniquely named temporary file, `fsync` it, atomically rename it over the checkpoint, and sync the containing directory where supported.
5. Remove the intent and sync the directory. Only then return success.

Recovery rules make the two writes monotonic instead of requiring impossible cross-file atomicity:

- Log equals checkpoint: normal.
- Log has a suffix beyond the checkpoint with a matching append intent: recovery verifies it is a byte prefix of the exact intended batch, rewrites the whole batch, and advances the checkpoint. A complete suffix without an intent fails closed because its transaction boundary is unknown.
- Log has an incomplete final byte suffix beyond the checkpoint: mutation startup quarantines the discarded bytes and durably publishes a recovery intent containing the checkpoint anchor and exact `storage_recovered` event before truncating. It then truncates to the acknowledged boundary, syncs, appends that event, and advances the checkpoint. A crash at any boundary resumes the same intent. Read-only status/verification report an incomplete recovery and never repair it.
- Log is shorter than the checkpoint, or diverges at/before it: integrity failure; no mutation or automatic repair is allowed. A missing last line is reported at that expected line.
- A missing checkpoint is accepted only for a brand-new empty ledger. Otherwise verification fails. Disaster recovery requires an explicit operator workflow; silently regenerating it would defeat final-line deletion detection.
- A surviving append or recovery intent is checked before genesis creation. If either data file is missing, mutation fails integrity validation instead of replacing crash evidence with a new ledger.

This protocol makes an acknowledged operation durable only after both log and checkpoint are synced while allowing safe roll-forward after a crash. It does not make the checkpoint an independent mutable projection. A consistently rehashed forged suffix can be detected only as a checkpoint-head mismatch, not localized to the attacker's first changed line; exact first-line localization is guaranteed for isolated edits/insertions/deletions and ordinary corruption, which is the supported threat model.

The durability scope is application/worker process failure after the operating system acknowledges writes. The implementation does not promise portable sudden-power-loss survival: Node cannot persist every newly created ancestor entry portably, and Windows can reject directory syncing. Deployments needing that guarantee must durably pre-provision the ledger directory on a tested local storage stack or provide a `LedgerStore` with an explicit power-loss durability contract.

### Threat model

The chain and checkpoint detect accidental corruption and edits limited to the log, including final-line truncation. They do not authenticate history against an attacker who can rewrite the log and checkpoint together, compute hashes, or replace the library. Stronger deployments should periodically publish/sign the head hash in an independent append-only system (for example, immutable object storage, a transparency service, or a platform audit log).

## File locking

The file store prepares a unique synced staging file containing owner metadata (`pid`, random token, acquisition time), then publishes it as the canonical lock using exclusive hard-link creation. Hard-link publication fails if any canonical path already exists, avoiding POSIX rename-over-empty-directory behavior and a crash-created lock with missing identity. Abandoned staging files are harmless and may be cleaned later. Contenders retry with bounded jitter until a configured timeout.

A canonical lock is reclaimable only when its age exceeds the stale threshold and the recorded local PID is demonstrably absent. Contenders serialize stale recovery through an immutable chain tied to that canonical token. A reaper generation is first fully written and synced in a unique staging file, then published by an exclusive hard link to a deterministic generation path. Each claim attempt has a fresh token, so an attempt that yielded cannot re-enter its old generation while a successor exists. If a generation's PID dies, contenders race to publish exactly one immutable successor path derived from that generation token. No generation is removed or overwritten while the canonical token can still be observed, eliminating incomplete metadata and remove/recreate ABA races. The winning live generation re-reads canonical ownership before moving it to a unique tombstone, with bounded ownership-revalidated retry for Windows sharing violations. Every failure after claiming a generation but before moving the canonical owner publishes an immutable relinquishment record, allowing one successor without conflating process liveness with operation liveness. Canonical acquisition similarly keeps its staging link through ownership verification and retires its publication on pre-return failure. Acquisition has one monotonic deadline across contention, stale recovery, bounded filesystem retries, and clamped jitter; no new canonical publication starts after it. Malformed ownership or PID-liveness uncertainty fails closed rather than risking concurrent writers.

Canonical retirement retains explicit phase state across retries. After the canonical path is moved, verification and deletion resume from the same token-specific tombstone instead of re-reading the absent canonical path. Failed-publication rollback retries transient sharing violations until its owned canonical path is safely retired; advisory staging cleanup is not awaited before returning a successfully verified lock.

This is a single-host protocol. Network filesystems, containers with unrelated PID namespaces, and multiple machines are unsupported. Every operation releases the lock in `finally`; crashes are handled by stale-lock recovery.

## Storage and library interfaces

The domain layer depends on a `LedgerStore` transaction interface rather than file paths. A transaction exposes verified replayed state plus an atomic event-batch append; domain services own transition validation and cap accounting. `FileLedgerStore` implements locking, durable append, checkpointing, recovery, and verification.

The public `PaidCallLedger` exposes focused operations for policy configuration, reserve, mark-dispatched, settle late/measured responses, mark inconclusive, record evidence, reconcile, authorize-and-reserve retry, expire, status, and verify. A higher-level `executePaidCall` helper coordinates provider calls and attaches a late-result observer after returning a timeout/inconclusive result.

The helper accepts an injected clock and timeout scheduler in tests. It never makes real API calls. Low-level methods remain available for process handover and crash-recovery workflows.

The executor appends `INCONCLUSIVE` when it observes a timeout or ambiguous transport failure. A process crash may leave an attempt in `DISPATCHED`; the ledger does not guess when a healthy-looking in-flight call is abandoned. The dispatch event records its local owner PID. A handover process can record `process_handover` only after that PID is demonstrably absent, either directly from `DISPATCHED` or by strengthening an existing timeout/transport `INCONCLUSIVE` state; automatic lookup requires an inconclusive fence. An operator may resolve `not_sent` directly from `RESERVED`, but after dispatch it also requires the recorded `process_handover`. A timeout from a still-live owner is deliberately insufficient because its adapter may send or answer late.

## CLI

The ESM CLI provides:

- `status`: validated JSON summary by policy revision, configured day, run, state, and over-cap warnings.
- `verify`: read-only full-chain and checkpoint verification; nonzero exit and physical line on failure.
- `reconcile`: manual evidence-backed resolution arguments. Automatic provider lookup remains in the library because adapters and credentials are application-owned.
- `expire`: append expiry events for eligible `RESERVED` attempts and report what changed.

CLI output is deterministic JSON by default for automation, with actionable errors on stderr and conventional nonzero exit codes. The library remains the primary API; provider adapters are supplied by consumers, while tests use simulated adapters.

## Simulated providers and tests

Two deterministic simulators share scenario fixtures:

- Lookup-capable provider: can return measured, not-sent, pending, or unknown lookup results by logical key/attempt.
- No-lookup provider: exposes only immediate/late call behavior and aggregate reports.

Scenarios cover success, known pre-send failure, timeout, lost response, late response, and crash/handover. Tests use child processes where process boundaries matter and fake clocks elsewhere.

Required acceptance tests:

1. Two parallel processes contend for a day cap that fits one reservation; exactly one succeeds.
2. A lost response becomes `INCONCLUSIVE`; the same key is refused until reconciliation or explicit possible-double-charge authorization.
3. A late answer after timeout settles the correct attempt exactly once, including duplicate callback delivery.
4. Editing, inserting, or deleting each representative line position (first, interior, final) makes `verify` fail and name the physical/expected line.
5. A child process killed after reserve and before settle leaves durable state that another process reconciles, with lookup and no-lookup variants.
6. A cap revision changed while a reservation waits on the lock is applied only in `latest` mode and refused in `exact` mode.

Additional tests cover expiry eligibility, inconclusive non-expiry, settlement over cap, conflicting double settlement, stale-lock refusal and manual cleanup, crash windows around checkpoint replacement, partial-tail recovery, invalid/unknown event schemas, timezone day boundaries, usage-type/context-tier pricing, unknown usage rejection, unsafe monetary values, evidence validation/redaction, and CLI exit behavior.

## Reliability, security, privacy, and observability

- All external input crosses strict Zod schemas; log replay fails closed on unknown or malformed data.
- Paths are fixed beneath a caller-selected ledger directory; event identifiers are generated internally and never interpolated into paths.
- File permissions are owner-only where the platform supports them. Documentation tells operators to protect the directory and avoid synced/network filesystems.
- The default event model stores identifiers, costs, usage metrics, evidence metadata/digests, and rationales—not prompts, model responses, API keys, or raw provider payloads.
- Domain errors have stable codes and structured context. Callers can inject a non-throwing observability callback for lock waits, cap refusal, inconclusive calls, recovery, reconciliation, and integrity failure.
- No telemetry or network access is built in.

## Replay growth and future evolution

The first implementation performs O(number of events) replay for each locked mutation and full verification. This is appropriate while logs remain modest and mutation latency stays inside the application's budget. The README will avoid a fabricated universal event threshold: hardware, filesystem, event size, and call rate dominate. Operators should benchmark their actual ledger and treat sustained replay/lock latency (for example, p95 above their pre-call budget) or large startup scans as the trigger.

The next step is a periodically written snapshot containing derived state, schema version, covered sequence, and covered head hash. The snapshot is only a cache: validate its anchor against the authoritative log/checkpoint, replay the suffix, and rebuild it when invalid. Later multi-host use should replace the file store with a transactional database/advisory-lock implementation and externally anchor signed head hashes. Neither optimization changes domain events or public reconciliation semantics.

## Delivery and quality gates

- Package exports ESM JavaScript, type declarations, and explicit public entry points; Node 22 is enforced in package metadata and CI.
- CI installs from the lockfile, type-checks, tests, builds, and verifies formatting/lint rules on Linux and Windows because file semantics matter.
- The README states guarantees, non-guarantees, operating assumptions, quick-start usage, state semantics, reconciliation procedure, integrity threat model, and scaling guidance.
- A short design-decisions note records consequential calls and alternatives.
- Before completion, an independent GPT-Sol reviewer at high reasoning examines correctness, security, failure recovery, tests, and documentation; material findings are fixed or explicitly documented.

## Builder-owned details

The builder may choose focused file/module names, exact error class layout, the deterministic serializer implementation, test-fixture organization, CLI argument syntax, retry backoff constants, and formatting/lint tooling, provided the interfaces and guarantees above remain intact and no runtime dependency beyond Zod is introduced.
