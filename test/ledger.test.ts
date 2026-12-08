import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LedgerError } from "../src/domain/errors.js";
import { PaidCallLedger } from "../src/ledger.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-domain-${process.pid}-${crypto.randomUUID()}`,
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

describe("PaidCallLedger caps and policy", () => {
  let now: Date;
  let sequence: number;
  let ledger: PaidCallLedger;

  beforeEach(async () => {
    now = new Date("2026-12-03T10:00:00.000Z");
    sequence = 0;
    const directory = await tempDirectory();
    ledger = new PaidCallLedger({
      store: new FileLedgerStore({ directory, clock: () => new Date(now) }),
      clock: () => new Date(now),
      idFactory: (prefix) => `${prefix}_${++sequence}`,
    });
    await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
    await ledger.configurePolicy({
      runCapMicros: 100,
      dayCapMicros: 150,
      reservationTtlMs: 60_000,
    });
  });

  const provider = (lookupKey: string) => ({
    providerId: "simulated",
    accountScope: "tenant-a",
    lookupKey,
  });

  it("accepts an estimate exactly at both caps and refuses the next call", async () => {
    await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 100,
      provider: provider("lookup-1"),
      policy: { mode: "exact", revision: 1 },
    });

    await expect(
      ledger.reserve({
        logicalKey: "logical-2",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: provider("lookup-2"),
        policy: { mode: "exact", revision: 1 },
      }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "CAP_EXCEEDED",
      context: expect.objectContaining({ dimension: "run" }),
    });
  });

  it("enforces the day cap across different runs", async () => {
    await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 100,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });

    await expect(
      ledger.reserve({
        logicalKey: "logical-2",
        runId: "run-2",
        estimatedCostMicros: 51,
        provider: provider("lookup-2"),
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "CAP_EXCEEDED",
      context: expect.objectContaining({ dimension: "day" }),
    });
  });

  it("refuses process handover while the dispatch owner is still alive", async () => {
    const attempt = await ledger.reserve({
      logicalKey: "logical-live-owner",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: provider("lookup-live-owner"),
      policy: { mode: "latest" },
    });
    await ledger.markDispatched({ attemptId: attempt.attemptId });

    await expect(
      ledger.markInconclusive({
        attemptId: attempt.attemptId,
        reason: "process_handover",
      }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId)?.status,
    ).toBe("DISPATCHED");
  });

  it("refuses timeout reports from a process that does not own dispatch", async () => {
    const attempt = await ledger.reserve({
      logicalKey: "logical-foreign-owner",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: provider("lookup-foreign-owner"),
      policy: { mode: "latest" },
    });
    await ledger.store.transact(async (transaction) => {
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: "evt_foreign_dispatch",
          type: "call_dispatched",
          recordedAt: now.toISOString(),
          payload: {
            attemptId: attempt.attemptId,
            ownerPid: process.pid + 1,
          },
        },
      ]);
    });

    await expect(
      ledger.markInconclusive({
        attemptId: attempt.attemptId,
        reason: "timeout",
      }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId)?.status,
    ).toBe("DISPATCHED");
  });

  it("requires an explicit choice when the policy revision changed", async () => {
    await ledger.configurePolicy({
      runCapMicros: 200,
      dayCapMicros: 300,
      reservationTtlMs: 60_000,
    });

    await expect(
      ledger.reserve({
        logicalKey: "logical-exact",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: provider("lookup-exact"),
        policy: { mode: "exact", revision: 1 },
      }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "POLICY_REVISION_MISMATCH",
    });
    await expect(
      ledger.reserve({
        logicalKey: "logical-latest",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: provider("lookup-latest"),
        policy: { mode: "latest" },
      }),
    ).resolves.toMatchObject({ policyRevision: 2 });
  });

  it("rejects a policy whose reservation deadline cannot be represented", async () => {
    await expect(
      ledger.configurePolicy({
        runCapMicros: 200,
        dayCapMicros: 300,
        reservationTtlMs: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect((await ledger.status()).policy?.revision).toBe(1);
  });

  it("rejects a policy whose deadline is outside the event timestamp format", async () => {
    const year10001 = new Date("+010001-01-01T00:00:00.000Z").getTime();
    const ttl = year10001 - now.getTime();
    await expect(
      ledger.configurePolicy({
        runCapMicros: 200,
        dayCapMicros: 300,
        reservationTtlMs: ttl,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect((await ledger.status()).policy?.revision).toBe(1);
  });

  it("uses the configured timezone for day-cap boundaries", async () => {
    await ledger.configurePolicy({
      runCapMicros: 200,
      dayCapMicros: 150,
      reservationTtlMs: 48 * 60 * 60_000,
      dayCapTimezone: "America/Los_Angeles",
    });
    now = new Date("2026-12-03T23:30:00.000Z");
    await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 100,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });

    now = new Date("2026-12-04T07:30:00.000Z");
    await expect(
      ledger.reserve({
        logicalKey: "logical-2",
        runId: "run-2",
        estimatedCostMicros: 100,
        provider: provider("lookup-2"),
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject({ code: "CAP_EXCEEDED" });

    now = new Date("2026-12-04T08:30:00.000Z");
    await expect(
      ledger.reserve({
        logicalKey: "logical-3",
        runId: "run-3",
        estimatedCostMicros: 100,
        provider: provider("lookup-3"),
        policy: { mode: "latest" },
      }),
    ).resolves.toMatchObject({ estimatedCostMicros: 100 });
  });

  it("materializes due expiry before checking a new reservation", async () => {
    const first = await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 100,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });
    now = new Date("2026-12-03T10:01:00.001Z");

    await expect(
      ledger.reserve({
        logicalKey: "logical-2",
        runId: "run-1",
        estimatedCostMicros: 100,
        provider: provider("lookup-2"),
        policy: { mode: "latest" },
      }),
    ).resolves.toMatchObject({ estimatedCostMicros: 100 });
    expect(
      (await ledger.status()).attempts.get(first.attemptId)?.status,
    ).toBe("EXPIRED");
  });

  it("persists expiry events even when the next reservation is rejected", async () => {
    const expired = await ledger.reserve({
      logicalKey: "logical-expired",
      runId: "run-expired",
      estimatedCostMicros: 50,
      provider: provider("lookup-expired"),
      policy: { mode: "latest" },
    });

    now = new Date("2026-12-03T10:00:30.000Z");
    await ledger.configurePolicy({
      runCapMicros: 100,
      dayCapMicros: 150,
      reservationTtlMs: 60 * 60_000,
    });
    await ledger.reserve({
      logicalKey: "logical-active",
      runId: "run-active",
      estimatedCostMicros: 100,
      provider: provider("lookup-active"),
      policy: { mode: "latest" },
    });

    now = new Date("2026-12-03T10:01:00.001Z");
    await expect(
      ledger.reserve({
        logicalKey: "logical-rejected",
        runId: "run-rejected",
        estimatedCostMicros: 60,
        provider: provider("lookup-rejected"),
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject({ code: "CAP_EXCEEDED" });

    expect(
      (await ledger.status()).attempts.get(expired.attemptId)?.status,
    ).toBe("EXPIRED");
  });

  it("never expires an inconclusive attempt", async () => {
    const reserved = await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 80,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });
    await ledger.markDispatched({ attemptId: reserved.attemptId });
    await ledger.markInconclusive({
      attemptId: reserved.attemptId,
      reason: "timeout",
    });
    now = new Date("2026-12-03T11:00:00.000Z");

    expect(await ledger.expire()).toEqual([]);
    const status = await ledger.status();
    expect(status.attempts.get(reserved.attemptId)?.status).toBe(
      "INCONCLUSIVE",
    );
    expect(status.currentDayExposureMicros).toBe(80n);
  });

  it("logs expiry and refuses dispatch after the deadline", async () => {
    const reserved = await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 80,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });
    now = new Date("2026-12-03T10:01:00.000Z");

    await expect(
      ledger.markDispatched({ attemptId: reserved.attemptId }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "RESERVATION_EXPIRED",
    });
    expect(
      (await ledger.status()).attempts.get(reserved.attemptId)?.status,
    ).toBe("EXPIRED");
  });

  it("refuses the same logical key after restart and handover", async () => {
    const first = await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });
    const handedOver = new PaidCallLedger({
      store: ledger.store,
      clock: () => new Date(now),
      idFactory: (prefix) => `${prefix}_handover`,
    });

    await expect(
      handedOver.reserve({
        logicalKey: "logical-1",
        runId: "run-1",
        estimatedCostMicros: 10,
        provider: provider("lookup-2"),
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "IDEMPOTENCY_CONFLICT",
      context: expect.objectContaining({ attemptId: first.attemptId }),
    });
  });

  it("reuses a key safely after expiry with the next attempt number", async () => {
    const first = await ledger.reserve({
      logicalKey: "logical-safe",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });
    now = new Date("2026-12-03T10:01:00.001Z");

    const second = await ledger.reserve({
      logicalKey: "logical-safe",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: provider("lookup-2"),
      policy: { mode: "latest" },
    });
    expect(first.attemptNumber).toBe(1);
    expect(second.attemptNumber).toBe(2);
    expect((await ledger.status()).attempts.get(first.attemptId)?.status).toBe(
      "EXPIRED",
    );
  });

  it("serializes bigint totals to decimal strings for JSON status", async () => {
    await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: provider("lookup-1"),
      policy: { mode: "latest" },
    });

    expect(PaidCallLedger.toJsonStatus(await ledger.status())).toMatchObject({
      currentDayExposureMicros: "10",
      runExposureMicros: { "run-1": "10" },
    });
  });
});
