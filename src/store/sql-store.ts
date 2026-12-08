import { z } from "zod";

import { GENESIS_HASH, hashEvent } from "../domain/hash.js";
import {
  ledgerEventSchema,
  type LedgerEvent,
  type UnhashedLedgerEvent,
} from "../domain/schema.js";
import { replayEvents, type LedgerState } from "../domain/replay.js";
import { LedgerError } from "../domain/errors.js";
import type {
  LedgerStore,
  LedgerTransaction,
  VerificationResult,
} from "./types.js";

export interface SqlQueryResult<Row = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount?: number;
}

export interface SqlClient {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlQueryResult<Row>>;
}

export interface SqlTransactionDatabase {
  transaction<T>(callback: (client: SqlClient) => Promise<T>): Promise<T>;
}

export interface SqlLedgerStoreOptions {
  readonly ledgerKey: string;
  readonly database: SqlTransactionDatabase;
}

interface HeadRow {
  readonly sequence: number | string;
  readonly head_hash: string;
}

interface EventRow {
  readonly sequence: number | string;
  readonly previous_hash: string;
  readonly event_hash: string;
  readonly event: unknown;
}

const optionsSchema = z
  .object({ ledgerKey: z.string().min(1).max(256) })
  .strict();

function toNumber(value: number | string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new LedgerError("INTEGRITY_ERROR", "SQL ledger sequence is invalid");
  }
  return parsed;
}

export class SqlLedgerStore implements LedgerStore {
  readonly #ledgerKey: string;
  readonly #database: SqlTransactionDatabase;

  public constructor(options: SqlLedgerStoreOptions) {
    const parsed = optionsSchema.parse({ ledgerKey: options.ledgerKey });
    this.#ledgerKey = parsed.ledgerKey;
    this.#database = options.database;
  }

  async #load(
    client: SqlClient,
    lockHead = true,
  ): Promise<{ readonly state: LedgerState; readonly head: HeadRow }> {
    const headResult = await client.query<HeadRow>(
      `SELECT ledger_key, sequence, head_hash FROM paid_call_ledger_heads WHERE ledger_key = $1${lockHead ? " FOR UPDATE" : ""}`,
      [this.#ledgerKey],
    );
    const head = headResult.rows[0];
    if (head === undefined) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "SQL ledger head was not created",
      );
    }
    const eventResult = await client.query<EventRow>(
      "SELECT sequence, previous_hash, event_hash, event FROM paid_call_ledger_events WHERE ledger_key = $1 ORDER BY sequence",
      [this.#ledgerKey],
    );
    const events = eventResult.rows.map((row, index) => {
      let rawEvent: unknown = row.event;
      if (typeof row.event === "string") {
        try {
          rawEvent = JSON.parse(row.event) as unknown;
        } catch {
          throw new LedgerError(
            "INTEGRITY_ERROR",
            "SQL ledger event JSON is invalid",
            {
              line: index + 1,
            },
          );
        }
      }
      const event = ledgerEventSchema.safeParse(rawEvent);
      if (
        !event.success ||
        toNumber(row.sequence) !== index + 1 ||
        row.previous_hash !== event.data.previousHash ||
        row.event_hash !== event.data.hash
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "SQL ledger event sequence or schema is invalid",
          { line: index + 1 },
        );
      }
      return event.data;
    });
    const state = replayEvents(events);
    const sequence = toNumber(head.sequence);
    if (sequence !== events.length || head.head_hash !== state.headHash) {
      if (!lockHead) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "SQL ledger changed during read; retrying",
          { line: 1 },
        );
      }
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "SQL ledger checkpoint does not match its event history",
        {
          line: Math.max(1, Math.min(sequence + 1, events.length + 1)),
        },
      );
    }
    if (!lockHead) {
      const confirmation = await client.query<HeadRow>(
        "SELECT ledger_key, sequence, head_hash FROM paid_call_ledger_heads WHERE ledger_key = $1",
        [this.#ledgerKey],
      );
      const confirmed = confirmation.rows[0];
      if (
        confirmed === undefined ||
        toNumber(confirmed.sequence) !== sequence ||
        confirmed.head_hash !== head.head_hash
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "SQL ledger changed during read; retrying",
          { line: 1 },
        );
      }
    }
    return { state, head };
  }

  public async transact<T>(
    operation: (transaction: LedgerTransaction) => Promise<T>,
  ): Promise<T> {
    return this.#database.transaction(async (client) => {
      const existingEvents = await client.query<EventRow>(
        "SELECT sequence, previous_hash, event_hash, event FROM paid_call_ledger_events WHERE ledger_key = $1 ORDER BY sequence",
        [this.#ledgerKey],
      );
      const existingHead = await client.query<HeadRow>(
        "SELECT ledger_key, sequence, head_hash FROM paid_call_ledger_heads WHERE ledger_key = $1",
        [this.#ledgerKey],
      );
      if (
        existingHead.rows[0] === undefined &&
        existingEvents.rows.length > 0
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "SQL ledger events exist without their head checkpoint",
          { line: 1 },
        );
      }
      await client.query(
        "INSERT INTO paid_call_ledger_heads (ledger_key, sequence, head_hash) VALUES ($1, 0, $2) ON CONFLICT (ledger_key) DO NOTHING",
        [this.#ledgerKey, GENESIS_HASH],
      );
      const loaded = await this.#load(client);
      let state = loaded.state;
      let active = true;
      const transaction: LedgerTransaction = {
        get state() {
          return state;
        },
        append: async (unhashedEvents: readonly UnhashedLedgerEvent[]) => {
          if (!active)
            throw new LedgerError(
              "INVALID_TRANSITION",
              "SQL ledger transaction is no longer active",
            );
          let previousHash = state.headHash;
          const hashed: LedgerEvent[] = [];
          for (const event of unhashedEvents) {
            const next = hashEvent(event, previousHash);
            hashed.push(next);
            previousHash = next.hash;
          }
          for (const event of hashed) {
            await client.query(
              "INSERT INTO paid_call_ledger_events (ledger_key, sequence, previous_hash, event_hash, event) VALUES ($1, $2, $3, $4, $5::jsonb)",
              [
                this.#ledgerKey,
                event.sequence,
                event.previousHash,
                event.hash,
                JSON.stringify(event),
              ],
            );
          }
          await client.query(
            "UPDATE paid_call_ledger_heads SET sequence = $1, head_hash = $2, updated_at = now() WHERE ledger_key = $3",
            [state.eventCount + hashed.length, previousHash, this.#ledgerKey],
          );
          // Replay the complete history through the database so derived state remains authoritative.
          const reloaded = await this.#load(client);
          state = reloaded.state;
          return hashed;
        },
      };
      try {
        return await operation(transaction);
      } finally {
        active = false;
      }
    });
  }

  public async read(): Promise<LedgerState> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.#database.transaction(async (client) => {
          const result = await client.query<HeadRow>(
            "SELECT ledger_key, sequence, head_hash FROM paid_call_ledger_heads WHERE ledger_key = $1",
            [this.#ledgerKey],
          );
          if (result.rows[0] === undefined) {
            const events = await client.query<EventRow>(
              "SELECT sequence, previous_hash, event_hash, event FROM paid_call_ledger_events WHERE ledger_key = $1 ORDER BY sequence",
              [this.#ledgerKey],
            );
            if (events.rows.length > 0) {
              throw new LedgerError(
                "INTEGRITY_ERROR",
                "SQL ledger events exist without their head checkpoint",
                { line: 1 },
              );
            }
            return replayEvents([]);
          }
          return (await this.#load(client, attempt < 2 ? false : true)).state;
        });
      } catch (error) {
        lastError = error;
        if (
          !(error instanceof LedgerError) ||
          !error.message.includes("changed during read")
        )
          throw error;
      }
    }
    throw lastError;
  }

  public async verify(): Promise<VerificationResult> {
    try {
      const state = await this.read();
      return {
        ok: true,
        lineCount: state.eventCount,
        headHash: state.headHash,
        checkpointLag: 0,
      };
    } catch (error) {
      if (error instanceof LedgerError) {
        return {
          ok: false,
          line:
            typeof error.context["line"] === "number"
              ? error.context["line"]
              : 1,
          message: error.message,
        };
      }
      throw error;
    }
  }
}
