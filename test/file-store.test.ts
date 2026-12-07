import {
  appendFile,
  mkdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import { GENESIS_HASH, hashEvent } from "../src/domain/hash.js";
import type { UnhashedLedgerEvent } from "../src/domain/schema.js";
import { FileLedgerStore } from "../src/store/file-store.js";
import { PaidCallLedger } from "../src/ledger.js";

const cleanup: string[] = [];
const recordedAt = "2026-12-03T10:00:00.000Z";

async function tempDirectory(): Promise<string> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-store-${process.pid}-${crypto.randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  cleanup.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function initialization(sequence = 1): UnhashedLedgerEvent {
  return {
    schemaVersion: 1,
    sequence,
    eventId: `evt_${sequence}`,
    type: "ledger_initialized",
    recordedAt,
    payload: { ledgerId: "ledger_1", currency: "USD" },
  };
}

function policy(sequence: number, revision: number): UnhashedLedgerEvent {
  return {
    schemaVersion: 1,
    sequence,
    eventId: `evt_${sequence}`,
    type: "policy_configured",
    recordedAt,
    payload: {
      revision,
      runCapMicros: 1_000,
      dayCapMicros: 2_000,
      reservationTtlMs: 60_000,
    },
  };
}

async function appendEvents(
  store: FileLedgerStore,
  events: UnhashedLedgerEvent[],
): Promise<void> {
  await store.transact(async (transaction) => {
    await transaction.append(events);
  });
}

describe("FileLedgerStore durability", () => {
  it("writes an anchored snapshot and falls back when the cache is invalid", async () => {
    const directory = await tempDirectory();
    const ledger = new PaidCallLedger({
      store: new FileLedgerStore({
        directory,
        snapshotIntervalEvents: 1,
        snapshotIntegrityKey: "snapshot-integrity-key-1",
      }),
    });
    await ledger.initialize({ ledgerId: "snapshot", currency: "USD" });
    await ledger.configurePolicy({
      runCapMicros: 100,
      dayCapMicros: 100,
      reservationTtlMs: 60_000,
    });

    const snapshotPath = join(directory, "snapshot.json");
    const rawSnapshot = await readFile(snapshotPath, "utf8");
    const snapshot = JSON.parse(rawSnapshot) as {
      schemaVersion: number;
      sequence: number;
      headHash: string;
    };
    expect(snapshot).toMatchObject({ schemaVersion: 1, sequence: 2 });

    const tampered = JSON.parse(rawSnapshot) as {
      state: { policy: { dayCapMicros: number } };
    };
    tampered.state.policy.dayCapMicros = 1;
    await writeFile(snapshotPath, JSON.stringify(tampered), "utf8");
    expect((await ledger.status()).policy?.dayCapMicros).toBe(100);

    await writeFile(snapshotPath, '{"schemaVersion":1,"sequence":999}', "utf8");
    expect((await ledger.status()).policy?.dayCapMicros).toBe(100);
  });

  it("replays only events after a valid snapshot anchor", async () => {
    const directory = await tempDirectory();
    let id = 0;
    const ledger = new PaidCallLedger({
      store: new FileLedgerStore({
        directory,
        snapshotIntervalEvents: 2,
        snapshotIntegrityKey: "snapshot-integrity-key-2",
      }),
      idFactory: (prefix) => `${prefix}_snapshot_${++id}`,
    });
    await ledger.initialize({ ledgerId: "snapshot", currency: "USD" });
    await ledger.configurePolicy({
      runCapMicros: 100,
      dayCapMicros: 100,
      reservationTtlMs: 60_000,
    });
    const reserved = await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 7,
      provider: {
        providerId: "provider",
        accountScope: "account",
        lookupKey: "lookup-1",
      },
      policy: { mode: "latest" },
    });

    const snapshot = JSON.parse(
      await readFile(join(directory, "snapshot.json"), "utf8"),
    ) as { sequence: number };
    expect(snapshot.sequence).toBe(2);
    expect(
      (await ledger.status()).attempts.get(reserved.attemptId)?.status,
    ).toBe("RESERVED");
  });
  it("keeps retrying a transient release failure instead of stranding its lock", async () => {
    const directory = await tempDirectory();
    let releasing = false;
    let releaseReads = 0;
    let tombstoneFaultUntil = 0;
    const store = new FileLedgerStore({
      directory,
      lockOptions: {
        ownerReadFault: () => {
          if (!releasing) return;
          releaseReads += 1;
          if (releaseReads < 2) return;
          if (tombstoneFaultUntil === 0) {
            tombstoneFaultUntil = performance.now() + 1_100;
          }
          if (performance.now() >= tombstoneFaultUntil) return;
          const error = new Error("owner read busy") as NodeJS.ErrnoException;
          error.code = "EBUSY";
          throw error;
        },
      },
    });

    await store.transact(async () => {
      releasing = true;
    });
    const peer = new FileLedgerStore({ directory });
    await expect(peer.transact(async () => "acquired")).resolves.toBe(
      "acquired",
    );
  });

  it("holds the lock for an admitted append when the callback rejects", async () => {
    const directory = await tempDirectory();
    let signalWriteStarted: (() => void) | undefined;
    const writeStarted = new Promise<void>((resolve) => {
      signalWriteStarted = resolve;
    });
    let releaseWrite: (() => void) | undefined;
    const writeReleased = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const store = new FileLedgerStore({
      directory,
      faultInjector: async (stage) => {
        if (stage === "after_log_write") {
          signalWriteStarted?.();
          await writeReleased;
        }
      },
    });
    const operation = store.transact(async (transaction) => {
      void transaction.append([initialization()]).catch(() => undefined);
      await writeStarted;
      throw new Error("callback failed");
    });
    void operation.catch(() => undefined);
    await writeStarted;

    const peer = new FileLedgerStore({
      directory,
      lockOptions: { timeoutMs: 30, retryMinMs: 1, retryMaxMs: 2 },
    });
    await expect(peer.transact(async () => undefined)).rejects.toMatchObject({
      code: "LOCK_TIMEOUT",
    });
    releaseWrite?.();
    await expect(operation).rejects.toThrow("callback failed");
    await expect(store.verify()).resolves.toMatchObject({
      ok: true,
      lineCount: 1,
    });
  });

  it("poisons a transaction after an append fault", async () => {
    const directory = await tempDirectory();
    let fault = true;
    const store = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (fault && stage === "after_log_sync") {
          fault = false;
          throw new Error("append fault");
        }
      },
    });
    await expect(
      store.transact(async (transaction) => {
        await expect(transaction.append([initialization()])).rejects.toThrow(
          "append fault",
        );
        await expect(
          transaction.append([initialization()]),
        ).rejects.toMatchObject({
          code: "INVALID_TRANSITION",
        });
      }),
    ).rejects.toThrow("append fault");

    const recovered = new FileLedgerStore({ directory });
    await recovered.transact(async () => undefined);
    await expect(recovered.verify()).resolves.toMatchObject({
      ok: true,
      lineCount: 1,
    });
  });

  it("resumes an entire event batch from its durable append intent", async () => {
    const directory = await tempDirectory();
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if ((stage as string) === "after_append_intent") {
          throw new Error("crash after intent");
        }
      },
    });
    await expect(
      appendEvents(crashing, [initialization(), policy(2, 1)]),
    ).rejects.toThrow("crash after intent");
    const intent = JSON.parse(
      await readFile(join(directory, "append.json"), "utf8"),
    ) as { events: unknown[] };
    await appendFile(
      join(directory, "ledger.jsonl"),
      `${JSON.stringify(intent.events[0])}\n`,
      "utf8",
    );

    const recovered = new FileLedgerStore({ directory });
    await recovered.transact(async () => undefined);
    expect((await recovered.read()).policy?.revision).toBe(1);
    await expect(recovered.verify()).resolves.toMatchObject({
      ok: true,
      lineCount: 2,
      checkpointLag: 0,
    });
  });

  it("durably appends and replays an event batch", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });

    await appendEvents(store, [initialization(), policy(2, 1)]);

    const state = await store.read();
    expect(state.ledgerId).toBe("ledger_1");
    expect(state.policy?.revision).toBe(1);
    await expect(store.verify()).resolves.toMatchObject({
      ok: true,
      lineCount: 2,
      checkpointLag: 0,
    });
  });

  it("syncs the log before publishing the checkpoint", async () => {
    const directory = await tempDirectory();
    const stages: string[] = [];
    const store = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        stages.push(stage);
      },
    });

    await appendEvents(store, [initialization()]);

    expect(stages).toEqual([
      "after_append_intent",
      "after_log_write",
      "after_log_sync",
      "after_checkpoint_temp_sync",
      "after_checkpoint_rename",
    ]);
  });

  it.each([
    "after_log_write",
    "after_log_sync",
    "after_checkpoint_temp_sync",
    "after_checkpoint_rename",
  ] as const)(
    "recovers a child process killed at %s to a valid durable state",
    async (stage) => {
      const directory = await tempDirectory();
      const worker = fileURLToPath(
        new URL("./fixtures/store-crash-worker.ts", import.meta.url),
      );
      const child = spawn(
        process.execPath,
        ["--import", "tsx", worker, directory, stage],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      expect(exitCode, stderr).toBe(91);

      const recovered = new FileLedgerStore({
        directory,
        lockOptions: {
          staleMs: 0,
          timeoutMs: 2_000,
          retryMinMs: 1,
          retryMaxMs: 2,
        },
      });
      await recovered.transact(async () => undefined);
      expect((await recovered.read()).ledgerId).toBe("ledger_1");
      await expect(recovered.verify()).resolves.toMatchObject({
        ok: true,
        lineCount: 1,
        checkpointLag: 0,
      });
    },
    10_000,
  );

  it("rolls a valid durable suffix forward after checkpoint publication fails", async () => {
    const directory = await tempDirectory();
    let crash = true;
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (crash && stage === "after_log_sync") {
          crash = false;
          throw new Error("simulated crash");
        }
      },
    });

    await expect(appendEvents(crashing, [initialization()])).rejects.toThrow(
      "simulated crash",
    );
    const recovered = new FileLedgerStore({ directory });
    await recovered.transact(async () => undefined);
    expect((await recovered.read()).ledgerId).toBe("ledger_1");
    await expect(recovered.verify()).resolves.toMatchObject({
      ok: true,
      lineCount: 1,
      checkpointLag: 0,
    });
  });

  it("rejects bytes beyond a committed append intent target", async () => {
    const directory = await tempDirectory();
    let crash = true;
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (crash && stage === "after_checkpoint_rename") {
          crash = false;
          throw new Error("crash after committed checkpoint");
        }
      },
    });
    await expect(appendEvents(crashing, [initialization()])).rejects.toThrow(
      "crash after committed checkpoint",
    );
    const logPath = join(directory, "ledger.jsonl");
    await appendFile(logPath, '{"unrelated":', "utf8");
    const before = await readFile(logPath);
    const recovered = new FileLedgerStore({ directory });

    await expect(recovered.verify()).resolves.toMatchObject({
      ok: false,
      line: 2,
    });
    await expect(recovered.read()).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
      context: { line: 2 },
    });
    await expect(
      recovered.transact(async () => undefined),
    ).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
      context: { line: 2 },
    });
    expect(await readFile(logPath)).toEqual(before);
  });

  it("names a later divergent line within an intended append batch", async () => {
    const directory = await tempDirectory();
    const seed = new FileLedgerStore({ directory });
    await appendEvents(seed, [initialization()]);
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (stage === "after_append_intent") throw new Error("crash");
      },
    });
    await expect(
      appendEvents(crashing, [policy(2, 1), policy(3, 2)]),
    ).rejects.toThrow("crash");
    const intent = JSON.parse(
      await readFile(join(directory, "append.json"), "utf8"),
    ) as { events: unknown[] };
    await appendFile(
      join(directory, "ledger.jsonl"),
      `${JSON.stringify(intent.events[0])}\n{"divergent":`,
      "utf8",
    );

    await expect(crashing.verify()).resolves.toMatchObject({
      ok: false,
      line: 3,
    });
  });

  it("names bytes after a committed recovery event as the next line", async () => {
    const directory = await tempDirectory();
    const seed = new FileLedgerStore({ directory });
    await appendEvents(seed, [initialization()]);
    await appendFile(join(directory, "ledger.jsonl"), '{"partial":', "utf8");
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (stage === "after_checkpoint_rename") throw new Error("crash");
      },
    });
    await expect(crashing.transact(async () => undefined)).rejects.toThrow(
      "crash",
    );
    await appendFile(join(directory, "ledger.jsonl"), '{"extra":', "utf8");

    await expect(crashing.verify()).resolves.toMatchObject({
      ok: false,
      line: 3,
    });
  });

  it("does not treat missing data files as empty while an append intent survives", async () => {
    const directory = await tempDirectory();
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (stage === "after_append_intent") throw new Error("crash");
      },
    });
    await expect(appendEvents(crashing, [initialization()])).rejects.toThrow(
      "crash",
    );
    await unlink(join(directory, "ledger.jsonl"));
    await unlink(join(directory, "head.json"));
    const store = new FileLedgerStore({ directory });

    await expect(store.read()).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
    });
    await expect(store.verify()).resolves.toMatchObject({
      ok: false,
      line: 1,
    });
    await expect(store.transact(async () => undefined)).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
    });
    await expect(stat(join(directory, "ledger.jsonl"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(directory, "head.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("reports physical damage before an outstanding append intent", async () => {
    const directory = await tempDirectory();
    const seed = new FileLedgerStore({ directory });
    await appendEvents(seed, [initialization()]);
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (stage === "after_append_intent") throw new Error("crash");
      },
    });
    await expect(appendEvents(crashing, [policy(2, 1)])).rejects.toThrow(
      "crash",
    );
    await appendFile(join(directory, "ledger.jsonl"), "{malformed}\n", "utf8");

    await expect(crashing.verify()).resolves.toMatchObject({
      ok: false,
      line: 2,
    });
  });

  it("reports a partial suffix without repairing it during verify", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });
    await appendEvents(store, [initialization()]);
    await appendFile(join(directory, "ledger.jsonl"), '{"partial":', "utf8");

    await expect(store.verify()).resolves.toEqual({
      ok: false,
      line: 2,
      message: "Line 2 is not newline-terminated",
    });
    expect(await readFile(join(directory, "ledger.jsonl"), "utf8")).toContain(
      '{"partial":',
    );
  });

  it("quarantines a partial uncommitted suffix and logs recovery before mutation", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({
      directory,
      clock: () => new Date(recordedAt),
    });
    await appendEvents(store, [initialization()]);
    await appendFile(join(directory, "ledger.jsonl"), '{"partial":', "utf8");

    await store.transact(async () => undefined);

    const state = await store.read();
    expect(state.eventCount).toBe(2);
    const lines = (await readFile(join(directory, "ledger.jsonl"), "utf8"))
      .trimEnd()
      .split("\n");
    expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({
      type: "storage_recovered",
      payload: { discardedBytes: 11 },
    });
    const quarantine = join(directory, "quarantine");
    expect(
      await readFile(
        join(quarantine, JSON.parse(lines[1] ?? "{}").payload.quarantineFile),
        "utf8",
      ),
    ).toBe('{"partial":');
  });

  it.each(["after_recovery_intent", "after_recovery_truncate"])(
    "resumes partial-log recovery after a crash at %s",
    async (faultStage) => {
      const directory = await tempDirectory();
      const seed = new FileLedgerStore({ directory });
      await appendEvents(seed, [initialization()]);
      await appendFile(join(directory, "ledger.jsonl"), '{"partial":', "utf8");

      const crashing = new FileLedgerStore({
        directory,
        faultInjector: (stage) => {
          if ((stage as string) === faultStage) throw new Error("crash");
        },
      });
      await expect(crashing.transact(async () => undefined)).rejects.toThrow(
        "crash",
      );
      await expect(crashing.verify()).resolves.toMatchObject({ ok: false });
      await expect(crashing.read()).rejects.toMatchObject({
        code: "INTEGRITY_ERROR",
      });

      const recovered = new FileLedgerStore({ directory });
      await recovered.transact(async () => undefined);
      await expect(recovered.verify()).resolves.toMatchObject({
        ok: true,
        lineCount: 2,
        checkpointLag: 0,
      });
      const state = await recovered.read();
      expect(state.ledgerId).toBe("ledger_1");
    },
  );

  it("validates a durable recovery event before changing the log", async () => {
    const directory = await tempDirectory();
    const seed = new FileLedgerStore({ directory });
    await appendEvents(seed, [initialization()]);
    await appendFile(join(directory, "ledger.jsonl"), '{"partial":', "utf8");
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (stage === "after_recovery_intent") throw new Error("crash");
      },
    });
    await expect(crashing.transact(async () => undefined)).rejects.toThrow(
      "crash",
    );
    const recoveryPath = join(directory, "recovery.json");
    const intent = JSON.parse(await readFile(recoveryPath, "utf8")) as {
      recovery: { hash: string };
    };
    intent.recovery.hash = "f".repeat(64);
    await writeFile(recoveryPath, `${JSON.stringify(intent)}\n`, "utf8");
    const before = await readFile(join(directory, "ledger.jsonl"));

    const recovered = new FileLedgerStore({ directory });
    await expect(
      recovered.transact(async () => undefined),
    ).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
    });
    expect(await readFile(join(directory, "ledger.jsonl"))).toEqual(before);
  });

  it("does not discard a tail that changed after recovery intent was written", async () => {
    const directory = await tempDirectory();
    const seed = new FileLedgerStore({ directory });
    await appendEvents(seed, [initialization()]);
    await appendFile(join(directory, "ledger.jsonl"), '{"original":', "utf8");
    const crashing = new FileLedgerStore({
      directory,
      faultInjector: (stage) => {
        if (stage === "after_recovery_intent") throw new Error("crash");
      },
    });
    await expect(crashing.transact(async () => undefined)).rejects.toThrow(
      "crash",
    );
    const logPath = join(directory, "ledger.jsonl");
    const firstLine = (await readFile(logPath, "utf8")).split("\n")[0];
    await writeFile(logPath, `${firstLine}\n{"different":`, "utf8");
    const before = await readFile(logPath);

    const recovered = new FileLedgerStore({ directory });
    await expect(recovered.verify()).resolves.toMatchObject({
      ok: false,
      line: 2,
    });
    await expect(
      recovered.transact(async () => undefined),
    ).rejects.toMatchObject({ code: "INTEGRITY_ERROR" });
    expect(await readFile(logPath)).toEqual(before);
  });

  it("fails when a nonempty log has no trusted checkpoint", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });
    await appendEvents(store, [initialization()]);
    await unlink(join(directory, "head.json"));

    await expect(store.verify()).resolves.toMatchObject({
      ok: false,
      line: 1,
    });
    await expect(store.read()).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
    });
  });

  it("fails when the log is shorter than the trusted checkpoint", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });
    await appendEvents(store, [initialization(), policy(2, 1)]);
    const firstLine = (
      await readFile(join(directory, "ledger.jsonl"), "utf8")
    ).split("\n")[0];
    await writeFile(join(directory, "ledger.jsonl"), `${firstLine}\n`, "utf8");

    await expect(store.verify()).resolves.toMatchObject({
      ok: false,
      line: 2,
    });
  });

  it("treats an empty new directory as a genesis checkpoint", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });
    await store.transact(async () => undefined);

    expect(
      JSON.parse(await readFile(join(directory, "head.json"), "utf8")),
    ).toEqual({
      schemaVersion: 1,
      sequence: 0,
      headHash: GENESIS_HASH,
    });
  });
});

describe("FileLedgerStore verification", () => {
  it("does not create storage while reading an absent ledger", async () => {
    const directory = join(
      tmpdir(),
      `paid-call-ledger-absent-${process.pid}-${crypto.randomUUID()}`,
    );
    cleanup.push(directory);
    const store = new FileLedgerStore({ directory });

    await expect(store.verify()).resolves.toMatchObject({
      ok: true,
      lineCount: 0,
    });
    expect((await store.read()).eventCount).toBe(0);
    await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  async function seeded(): Promise<{
    directory: string;
    store: FileLedgerStore;
  }> {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });
    await appendEvents(store, [initialization(), policy(2, 1), policy(3, 2)]);
    return { directory, store };
  }

  it("rejects a valid hash-chained suffix without a durable append intent", async () => {
    const { directory, store } = await seeded();
    const state = await store.read();
    const unframed = hashEvent(policy(4, 3), state.headHash);
    await appendFile(
      join(directory, "ledger.jsonl"),
      `${JSON.stringify(unframed)}\n`,
      "utf8",
    );

    await expect(store.read()).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
      context: { line: 4 },
    });
    await expect(store.verify()).resolves.toMatchObject({
      ok: false,
      line: 4,
    });
    await expect(store.transact(async () => undefined)).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
      context: { line: 4 },
    });
  });

  it("reports an unframed complete event before a later partial fragment", async () => {
    const { directory, store } = await seeded();
    const state = await store.read();
    const unframed = hashEvent(policy(4, 3), state.headHash);
    const logPath = join(directory, "ledger.jsonl");
    await appendFile(
      logPath,
      `${JSON.stringify(unframed)}\n{"partial":`,
      "utf8",
    );
    const before = await readFile(logPath);

    await expect(store.verify()).resolves.toMatchObject({
      ok: false,
      line: 4,
    });
    await expect(store.transact(async () => undefined)).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
      context: { line: 4 },
    });
    expect(await readFile(logPath)).toEqual(before);
  });

  it("rejects duplicate JSON properties even when the parsed event hash matches", async () => {
    const { directory, store } = await seeded();
    const logPath = join(directory, "ledger.jsonl");
    const lines = (await readFile(logPath, "utf8")).trimEnd().split("\n");
    const firstLine = lines[0];
    if (firstLine === undefined) throw new Error("seeded log is empty");
    lines[0] = firstLine.replace(
      '"schemaVersion":1',
      '"schemaVersion":1,"schemaVersion":1',
    );
    await writeFile(logPath, `${lines.join("\n")}\n`, "utf8");

    await expect(store.verify()).resolves.toMatchObject({
      ok: false,
      line: 1,
    });
    await expect(store.read()).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
      context: { line: 1 },
    });
  });

  it("rejects a UTF-8 BOM inserted at the start of an event line", async () => {
    const { directory, store } = await seeded();
    const logPath = join(directory, "ledger.jsonl");
    const log = await readFile(logPath);
    const secondLine = log.indexOf(0x0a) + 1;
    await writeFile(
      logPath,
      Buffer.concat([
        log.subarray(0, secondLine),
        Buffer.from([0xef, 0xbb, 0xbf]),
        log.subarray(secondLine),
      ]),
    );

    await expect(store.verify()).resolves.toMatchObject({
      ok: false,
      line: 2,
    });
  });

  it("waits for an active genesis publication before verifying", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });
    await writeFile(join(directory, "ledger.jsonl"), "", "utf8");
    await writeFile(
      join(directory, ".ledger.lock"),
      JSON.stringify({
        pid: process.pid,
        token: "initializing",
        acquiredAtMs: Date.now(),
      }),
      "utf8",
    );

    const verification = store.verify();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(
      join(directory, "head.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        sequence: 0,
        headHash: GENESIS_HASH,
      })}\n`,
      "utf8",
    );
    await unlink(join(directory, ".ledger.lock"));

    await expect(verification).resolves.toMatchObject({
      ok: true,
      lineCount: 0,
    });
  });

  it("keeps read and verify snapshots coherent during policy writes", async () => {
    const directory = await tempDirectory();
    const store = new FileLedgerStore({ directory });
    await appendEvents(store, [initialization(), policy(2, 1)]);
    const errors: unknown[] = [];
    let done = false;
    const readers = Array.from({ length: 4 }, async () => {
      while (!done) {
        try {
          await store.read();
          const result = await store.verify();
          if (!result.ok) errors.push(result);
        } catch (error) {
          errors.push(error);
        }
      }
    });
    try {
      for (let revision = 2; revision <= 16; revision += 1) {
        await appendEvents(store, [policy(revision + 1, revision)]);
      }
    } finally {
      done = true;
      await Promise.all(readers);
    }

    expect(errors).toEqual([]);
    await expect(store.verify()).resolves.toMatchObject({
      ok: true,
      lineCount: 17,
    });
  });

  it.each([
    ["first", 0, 1],
    ["interior", 1, 2],
    ["final", 2, 3],
  ] as const)(
    "names an edited %s line",
    async (_position, index, expectedLine) => {
      const { directory, store } = await seeded();
      const lines = (await readFile(join(directory, "ledger.jsonl"), "utf8"))
        .trimEnd()
        .split("\n");
      const edited = JSON.parse(lines[index] ?? "{}") as {
        payload: Record<string, unknown>;
      };
      edited.payload["tampered"] = true;
      lines[index] = JSON.stringify(edited);
      await writeFile(
        join(directory, "ledger.jsonl"),
        `${lines.join("\n")}\n`,
        "utf8",
      );

      await expect(store.verify()).resolves.toMatchObject({
        ok: false,
        line: expectedLine,
      });
    },
  );

  it.each([
    ["first", 0, 1, 1],
    ["interior", 1, 0, 2],
    ["final", 3, 0, 4],
  ] as const)(
    "names an inserted %s line",
    async (_position, index, sourceIndex, expectedLine) => {
      const { directory, store } = await seeded();
      const lines = (await readFile(join(directory, "ledger.jsonl"), "utf8"))
        .trimEnd()
        .split("\n");
      lines.splice(index, 0, lines[sourceIndex] ?? "");
      await writeFile(
        join(directory, "ledger.jsonl"),
        `${lines.join("\n")}\n`,
        "utf8",
      );

      await expect(store.verify()).resolves.toMatchObject({
        ok: false,
        line: expectedLine,
      });
    },
  );

  it.each([
    ["first", 0, 1],
    ["interior", 1, 2],
    ["final", 2, 3],
  ] as const)(
    "names a deleted %s line",
    async (_position, index, expectedLine) => {
      const { directory, store } = await seeded();
      const lines = (await readFile(join(directory, "ledger.jsonl"), "utf8"))
        .trimEnd()
        .split("\n");
      lines.splice(index, 1);
      await writeFile(
        join(directory, "ledger.jsonl"),
        `${lines.join("\n")}\n`,
        "utf8",
      );

      await expect(store.verify()).resolves.toMatchObject({
        ok: false,
        line: expectedLine,
      });
    },
  );
});
