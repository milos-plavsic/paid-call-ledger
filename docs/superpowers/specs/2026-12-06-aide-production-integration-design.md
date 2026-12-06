# Aide production integration design

## Intent

Make the paid-call ledger usable by AideLabs' API and worker services while preserving the standalone package's Node 22, ESM, strict TypeScript, Zod-only runtime constraint. The integration must reserve before an external model call, convert provider token usage into a versioned monetary cost, settle measured usage, and remain safe when a response is lost.

## Approaches

1. Add `pg` directly to the ledger. This makes SQL convenient but violates the package's runtime dependency constraint and couples the library to one client.
2. Keep the file store only and mount it into Aide containers. This cannot serialize reservations across Aide hosts and conflicts with PostgreSQL/Temporal deployment.
3. **Use an injected SQL transaction interface plus an Aide adapter.** The ledger owns event semantics and PostgreSQL schema/query logic; Aide supplies its existing `pg` pool transaction callback. This keeps runtime dependencies at Zod, supports shared hosts, and leaves the local file store for development.

## Decisions

- `SqlLedgerStore` receives `withTransaction<T>(callback)` and executes parameterized SQL through an injected connection. It stores canonical event JSON, sequence, previous/hash values, and the checkpoint in one database transaction. PostgreSQL row locking on a singleton ledger row serializes replay, cap checks, and appends.
- The SQL adapter requires a pre-created schema and refuses an unknown or divergent log head. It uses the same event replay engine as the file store, so financial semantics do not fork.
- `AidePaidCallAdapter` wraps a provider whose response contains usage tokens. A `ModelPricingTable` maps provider/model/currency and input/output token rates to integer micro-units using bigint-safe arithmetic. Missing usage or an unknown pricing revision is an inconclusive provider result, never a zero-cost success.
- Aide integration exposes a single `executeAideModelCall` helper that receives a stable logical key and run ID. It records provider/account/lookup identity and delegates timeout, late response, and reconciliation semantics to the existing executor.
- Node compatibility is widened to `>=22 <25`; Zod 4 remains the package's runtime version. Aide can consume the package from Node 24, while its Zod 3 schemas stay at the application boundary and are adapted through plain typed values rather than shared Zod instances.
- The SQL adapter does not import `pg`; Aide's existing pool/client supplies the adapter. This avoids duplicate pools, credentials, and runtime dependency conflicts.

## Non-goals

- Provider-specific pricing discovery, billing-report ingestion, or automatic aggregate attribution.
- Replacing Aide's existing PostgreSQL persistence layer.
- Claiming exactly-once provider execution when the provider has no idempotency or lookup contract.

## Operational boundary

The SQL store is the production deployment for multiple Aide API/worker instances. The JSONL store remains appropriate for local development and single-host diagnostics. Aide must run the supplied migration before enabling paid-call enforcement, configure pricing revisions explicitly, and alert on INCONCLUSIVE attempts and cap refusals.

## Future work

Add a signed external head anchor, pricing administration UI, aggregate report import, and property-based crash/state-machine tests against PostgreSQL.
