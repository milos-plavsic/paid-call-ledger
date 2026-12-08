# PostgreSQL and priced-provider integration

The library is host-neutral. A host application can use one ledger identity for each billing scope and share the same PostgreSQL database and ledger key across API and worker processes.

## PostgreSQL transaction bridge

The ledger accepts an injected transaction interface, allowing the host application's existing PostgreSQL pool to remain the only pool:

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
  ledgerKey: "production-usd",
  database,
});
```

Run `sql/001_paid_call_ledger.sql` through the normal migration pipeline before enabling calls. PostgreSQL row locking on the ledger head serializes reserve/cap-check/append across API and worker hosts. Do not use the file store on shared filesystems.

## Model calls and pricing

Wrap each paid model invocation with `executePricedProviderCall`. Keep `logicalKey` stable across retries and worker handovers, use a non-secret `accountScope`, and derive an attempt-specific provider lookup key. The configured ledger currency must equal the pricing entry currency. Pricing entries are immutable by revision; deploy a new revision instead of editing an old one.

Provider responses must include both input and output token counts. If a provider omits usage, returns an unknown model/revision, or times out, the attempt is inconclusive and remains charged at the reservation until reconciliation. Provider-specific evidence can be added later through `reconcileWith`; aggregate usage reports are evidence for an operator decision, not automatic proof.

Keep reconcile and expiry workers separate from request handling. Alert on unresolved inconclusive attempts, over-cap measured settlements, failed verification, and stale reservations. Store no API keys or prompt content in ledger identity fields or evidence references.

The package uses Zod 4 internally. Host applications using another Zod major version should pass plain validated values rather than sharing Zod schema instances; this avoids cross-version schema coupling while preserving strict validation at each boundary.
