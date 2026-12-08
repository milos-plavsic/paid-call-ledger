import { describe, expect, it } from "vitest";

import { PaidCallLedger } from "../src/ledger.js";
import {
  SqlLedgerStore,
  type SqlClient,
  type SqlQueryResult,
} from "../src/store/sql-store.js";

type Row = Record<string, unknown>;

class FakeSqlDatabase {
  readonly events: Row[] = [];
  head: Row | undefined;

  async transaction<T>(
    callback: (client: SqlClient) => Promise<T>,
  ): Promise<T> {
    return callback({
      query: async <R = Row>(text: string, values: readonly unknown[] = []) => {
        if (text.startsWith("INSERT INTO paid_call_ledger_heads")) {
          this.head ??= {
            ledger_key: values[0],
            sequence: 0,
            head_hash: "0".repeat(64),
          };
          return { rows: [], rowCount: 1 } as SqlQueryResult<R>;
        }
        if (text.startsWith("SELECT ledger_key"))
          return { rows: this.head ? [this.head] : [] } as SqlQueryResult<R>;
        if (text.startsWith("SELECT sequence, previous_hash"))
          return { rows: this.events } as SqlQueryResult<R>;
        if (text.startsWith("INSERT INTO paid_call_ledger_events")) {
          const event = JSON.parse(String(values[4])) as {
            previousHash: string;
            hash: string;
          };
          this.events.push({
            sequence: values[1],
            previous_hash: values[2],
            event_hash: values[3],
            event,
          });
          return { rows: [], rowCount: 1 } as SqlQueryResult<R>;
        }
        if (text.startsWith("UPDATE paid_call_ledger_heads")) {
          if (!this.head) throw new Error("missing head");
          this.head["sequence"] = values[0];
          this.head["head_hash"] = values[1];
          return { rows: [], rowCount: 1 } as SqlQueryResult<R>;
        }
        throw new Error(`unexpected SQL: ${text}`);
      },
    });
  }
}

describe("SqlLedgerStore", () => {
  it("persists and replays the same events through an injected transaction client", async () => {
    const database = new FakeSqlDatabase();
    const store = new SqlLedgerStore({
        ledgerKey: "production-ledger",
        database,
      });
    const ledger = new PaidCallLedger({ store });
    await ledger.initialize({ ledgerId: "test-ledger", currency: "USD" });
    await ledger.configurePolicy({
      runCapMicros: 100,
      dayCapMicros: 100,
      reservationTtlMs: 60_000,
    });

    const restored = new PaidCallLedger({
      store: new SqlLedgerStore({
        ledgerKey: "production-ledger",
        database,
      }),
    });
    expect((await restored.status()).policy?.dayCapMicros).toBe(100);
    expect(database.events).toHaveLength(2);
  });

  it("fails verification when redundant SQL hash columns diverge", async () => {
    const database = new FakeSqlDatabase();
    const ledger = new PaidCallLedger({
      store: new SqlLedgerStore({
        ledgerKey: "production-ledger",
        database,
      }),
    });
    await ledger.initialize({ ledgerId: "test-ledger", currency: "USD" });
    database.events[0]!["event_hash"] = "f".repeat(64);
    expect(await ledger.verify()).toMatchObject({ ok: false, line: 1 });
  });

  it("fails closed when events remain without a SQL head", async () => {
    const database = new FakeSqlDatabase();
    const ledger = new PaidCallLedger({
      store: new SqlLedgerStore({
        ledgerKey: "production-ledger",
        database,
      }),
    });
    await ledger.initialize({ ledgerId: "test-ledger", currency: "USD" });
    database.head = undefined;
    await expect(ledger.status()).rejects.toThrow(/head/i);
  });

  it("commits reservation expiry before rejecting a dispatch", async () => {
    const database = new FakeSqlDatabase();
    let now = new Date("2026-12-08T10:00:00.000Z");
    const ledger = new PaidCallLedger({
      store: new SqlLedgerStore({
        ledgerKey: "production-ledger",
        database,
      }),
      clock: () => now,
    });
    await ledger.initialize({ ledgerId: "test-ledger", currency: "USD" });
    await ledger.configurePolicy({
      runCapMicros: 100,
      dayCapMicros: 100,
      reservationTtlMs: 1_000,
    });
    const attempt = await ledger.reserve({
      logicalKey: "sql-expiry",
      runId: "run",
      estimatedCostMicros: 10,
      provider: {
        providerId: "sim",
        accountScope: "test",
        lookupKey: "sql-expiry",
      },
      policy: { mode: "latest" },
    });
    now = new Date("2026-12-08T10:00:01.001Z");
    await expect(
      ledger.markDispatched({ attemptId: attempt.attemptId }),
    ).rejects.toMatchObject({ code: "RESERVATION_EXPIRED" });
    expect(database.events.at(-1)?.["event"]).toMatchObject({
      type: "reservation_expired",
      payload: { attemptId: attempt.attemptId },
    });
  });
});
