# AideLabs integration

The library is deliberately host-neutral. AideLabs should create one ledger identity for each billing scope (for example, `aide-production-usd`) and use the same PostgreSQL database and `ledgerKey` from API and worker processes.

## PostgreSQL transaction bridge

The ledger accepts an injected transaction interface, so Aide's existing `pg` pool remains the only pool:

```ts
const database = {
  async transaction<T>(
    fn: (client: {
      query: (sql: string, values?: readonly unknown[]) => Promise<any>;
    }) => Promise<T>,
  ) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
};
const store = new SqlLedgerStore({
  ledgerKey: "aide-production-usd",
  database,
});
```

Run `sql/001_paid_call_ledger.sql` through the normal migration pipeline before enabling calls. PostgreSQL row locking on the ledger head serializes reserve/cap-check/append across API and worker hosts. Do not use the file store on shared filesystems.

## Model calls and pricing

Wrap each paid model invocation with `executeAideModelCall`. Keep `logicalKey` stable across retries and worker handovers, use a non-secret `accountScope`, and derive an attempt-specific provider lookup key. The configured ledger currency must equal the pricing entry currency. Pricing entries are immutable by revision; deploy a new revision instead of editing an old one.

Aide provider responses must include both input and output token counts. If a provider omits usage, returns an unknown model/revision, or times out, the attempt is inconclusive and remains charged at the reservation until reconciliation. Provider-specific evidence can be added later through `reconcileWith`; aggregate usage reports are evidence for an operator decision, not automatic proof.

Keep reconcile and expiry workers separate from request handling. Alert on unresolved inconclusive attempts, over-cap measured settlements, failed verification, and stale reservations. Store no API keys or prompt content in ledger identity fields or evidence references.

The package uses Zod 4 internally. Aide's Zod 3 application boundary should pass plain validated values to this package rather than sharing Zod schema instances; this avoids cross-version schema coupling while preserving strict validation at each boundary.
