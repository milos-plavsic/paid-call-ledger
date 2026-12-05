import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LedgerError } from "../src/domain/errors.js";
import { executePaidCall } from "../src/executor.js";
import { PaidCallLedger } from "../src/ledger.js";
import {
  LookupSimulatedProvider,
  NoLookupSimulatedProvider,
  type SimulationScenario,
} from "../src/simulator.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

async function ledgerForTest(): Promise<PaidCallLedger> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-executor-${process.pid}-${crypto.randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  cleanup.push(directory);
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory }),
  });
  await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
  await ledger.configurePolicy({
    runCapMicros: 1_000,
    dayCapMicros: 1_000,
    reservationTtlMs: 60_000,
  });
  return ledger;
}

async function ledgerWithIdFactory(
  idFactory: (prefix: string) => string,
): Promise<PaidCallLedger> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-executor-${process.pid}-${crypto.randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  cleanup.push(directory);
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory }),
    idFactory,
  });
  await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
  await ledger.configurePolicy({
    runCapMicros: 1_000,
    dayCapMicros: 1_000,
    reservationTtlMs: 60_000,
  });
  return ledger;
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const providers = [
  ["lookup", LookupSimulatedProvider],
  ["no lookup", NoLookupSimulatedProvider],
] as const;

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.each(providers)(
  "executePaidCall with %s provider",
  (_name, Provider) => {
    async function execute(scenario: SimulationScenario, timeoutMs = 50) {
      const ledger = await ledgerForTest();
      const adapter = new Provider({ scenario });
      const result = await executePaidCall({
        ledger,
        adapter,
        logicalKey: `logical-${crypto.randomUUID()}`,
        runId: "run-1",
        request: { prompt: "hello" },
        estimatedCostMicros: 100,
        policy: { mode: "latest" },
        timeoutMs,
      });
      return { ledger, result };
    }

    it("settles successful usage at the measured cost", async () => {
      const { ledger, result } = await execute({
        kind: "success",
        costMicros: 42,
        response: "ok",
      });

      expect(result).toMatchObject({ status: "settled", response: "ok" });
      expect(
        (await ledger.status()).attempts.get(result.attemptId)
          ?.effectiveCostMicros,
      ).toBe(42n);
    });

    it("resolves a proven pre-send failure as not_sent", async () => {
      const { ledger, result } = await execute({ kind: "not_sent" });

      expect(result.status).toBe("not_sent");
      expect(
        (await ledger.status()).attempts.get(result.attemptId),
      ).toMatchObject({
        status: "SETTLED",
        effectiveCostMicros: 0n,
        decision: { outcome: "not_sent" },
      });
    });

    it("keeps a lost response inconclusive", async () => {
      const { ledger, result } = await execute({ kind: "lost_response" }, 10);

      expect(result.status).toBe("inconclusive");
      expect(
        (await ledger.status()).attempts.get(result.attemptId),
      ).toMatchObject({
        status: "INCONCLUSIVE",
        effectiveCostMicros: 100n,
      });
    });

    it("keeps an ambiguous transport failure inconclusive", async () => {
      const { ledger, result } = await execute({ kind: "transport_error" });

      expect(result.status).toBe("inconclusive");
      expect(
        (await ledger.status()).attempts.get(result.attemptId)?.status,
      ).toBe("INCONCLUSIVE");
    });

    it("settles a late answer on the original attempt after returning timeout", async () => {
      const { ledger, result } = await execute(
        { kind: "late_success", delayMs: 30, costMicros: 73, response: "late" },
        5,
      );

      expect(result.status).toBe("inconclusive");
      await waitFor(async () => {
        const attempt = (await ledger.status()).attempts.get(result.attemptId);
        return attempt?.status === "SETTLED";
      });
      expect(
        (await ledger.status()).attempts.get(result.attemptId),
      ).toMatchObject({
        status: "SETTLED",
        effectiveCostMicros: 73n,
        decision: { outcome: "settled_measured" },
      });
    });
  },
);

it("reports a background late-settlement failure without an unhandled rejection", async () => {
  const ledger = await ledgerForTest();
  let deliverLate:
    | ((value: {
        kind: "success";
        costMicros: number;
        response: string;
        reference: string;
      }) => void)
    | undefined;
  const adapter = {
    providerId: "simulated",
    accountScope: "tenant-a",
    lookupKeyFor: ({ attemptToken }: { attemptToken: string }) => attemptToken,
    call: () =>
      new Promise<{
        kind: "success";
        costMicros: number;
        response: string;
        reference: string;
      }>((resolve) => {
        deliverLate = resolve;
      }),
  };
  let reportError: ((error: unknown) => void) | undefined;
  const reported = new Promise<unknown>((resolve) => {
    reportError = resolve;
  });
  const result = await executePaidCall({
    ledger,
    adapter,
    logicalKey: "logical-background-error",
    runId: "run-1",
    request: { prompt: "hello" },
    estimatedCostMicros: 100,
    policy: { mode: "latest" },
    timeoutMs: 5,
    onBackgroundError: (error) => reportError?.(error),
  });
  expect(result.status).toBe("inconclusive");
  const expected = new Error("simulated late persistence failure");
  Object.defineProperty(ledger, "recordEvidence", {
    value: async () => Promise.reject(expected),
  });
  deliverLate?.({
    kind: "success",
    costMicros: 20,
    response: "late",
    reference: "controlled-late-result",
  });

  await expect(reported).resolves.toBe(expected);
});

it("settles a late proven pre-send failure as not_sent", async () => {
  const ledger = await ledgerForTest();
  const result = await executePaidCall({
    ledger,
    adapter: {
      providerId: "simulated",
      accountScope: "tenant-a",
      lookupKeyFor: ({ attemptToken }) => attemptToken,
      call: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          kind: "not_sent" as const,
          reference: "late-not-sent",
          reason: "Transport proved no request left",
        };
      },
    },
    logicalKey: "logical-late-not-sent",
    runId: "run-1",
    request: { prompt: "hello" },
    estimatedCostMicros: 100,
    policy: { mode: "latest" },
    timeoutMs: 5,
  });
  expect(result.status).toBe("inconclusive");
  await waitFor(
    async () =>
      (await ledger.status()).attempts.get(result.attemptId)?.status ===
      "SETTLED",
  );
  expect((await ledger.status()).attempts.get(result.attemptId)).toMatchObject({
    effectiveCostMicros: 0n,
    decision: { outcome: "not_sent", decidedBy: "late_response" },
  });
});

it("settles usage for a maximum-length provider identifier", async () => {
  const ledger = await ledgerForTest();
  const result = await executePaidCall({
    ledger,
    adapter: {
      providerId: "p".repeat(256),
      accountScope: "tenant-a",
      lookupKeyFor: () => "max-provider-key",
      call: async () => ({
        kind: "success" as const,
        response: "ok",
        costMicros: 7,
        reference: "max-provider-result",
      }),
    },
    logicalKey: "logical-max-provider",
    runId: "run-1",
    request: { prompt: "hello" },
    estimatedCostMicros: 10,
    policy: { mode: "latest" },
    timeoutMs: 100,
  });

  expect(result.status).toBe("settled");
  expect((await ledger.status()).attempts.get(result.attemptId)).toMatchObject({
    status: "SETTLED",
    effectiveCostMicros: 7n,
  });
});

it("settles usage for a maximum-length valid attempt identifier", async () => {
  let sequence = 0;
  const ledger = await ledgerWithIdFactory((prefix) =>
    prefix === "att"
      ? "a".repeat(256)
      : `${prefix}_${++sequence}_${crypto.randomUUID()}`,
  );
  const result = await executePaidCall({
    ledger,
    adapter: new NoLookupSimulatedProvider({
      scenario: { kind: "success", costMicros: 7, response: "ok" },
    }),
    logicalKey: "logical-max-attempt",
    runId: "run-1",
    request: { prompt: "hello" },
    estimatedCostMicros: 10,
    policy: { mode: "latest" },
    timeoutMs: 100,
  });

  expect(result.status).toBe("settled");
  expect((await ledger.status()).attempts.get(result.attemptId)).toMatchObject({
    status: "SETTLED",
    effectiveCostMicros: 7n,
  });
});

it("derives distinct evidence IDs for distinct lone-surrogate attempt IDs", async () => {
  const attemptIds = ["\ud800", "\ud801"];
  let sequence = 0;
  const ledger = await ledgerWithIdFactory((prefix) =>
    prefix === "att"
      ? (attemptIds.shift() ?? `att_${++sequence}`)
      : `${prefix}_${++sequence}_${crypto.randomUUID()}`,
  );
  const adapter = new NoLookupSimulatedProvider({
    scenario: { kind: "success", costMicros: 7, response: "ok" },
  });

  for (const logicalKey of ["surrogate-a", "surrogate-b"]) {
    await expect(
      executePaidCall({
        ledger,
        adapter,
        logicalKey,
        runId: "run-1",
        request: { prompt: "hello" },
        estimatedCostMicros: 10,
        policy: { mode: "latest" },
        timeoutMs: 100,
      }),
    ).resolves.toMatchObject({ status: "settled" });
  }

  const state = await ledger.status();
  expect([...state.attempts.values()].map((attempt) => attempt.status)).toEqual(
    ["SETTLED", "SETTLED"],
  );
  expect(state.evidence.size).toBe(2);
});

it("persists a late result even when recording the timeout fails", async () => {
  const ledger = await ledgerForTest();
  const expected = new LedgerError("LOCK_TIMEOUT", "injected timeout write");
  Object.defineProperty(ledger, "markInconclusive", {
    value: async () => Promise.reject(expected),
  });

  await expect(
    executePaidCall({
      ledger,
      adapter: new NoLookupSimulatedProvider({
        scenario: {
          kind: "late_success",
          delayMs: 30,
          costMicros: 19,
          response: "late",
        },
      }),
      logicalKey: "logical-timeout-write-failure",
      runId: "run-1",
      request: { prompt: "hello" },
      estimatedCostMicros: 100,
      policy: { mode: "latest" },
      timeoutMs: 5,
    }),
  ).rejects.toBe(expected);

  await waitFor(async () => {
    const [attempt] = (await ledger.status()).attempts.values();
    return attempt?.status === "SETTLED";
  });
  const [attempt] = (await ledger.status()).attempts.values();
  expect(attempt).toMatchObject({
    status: "SETTLED",
    effectiveCostMicros: 19n,
  });
});

it("rejects timeout values above Node's supported timer range", async () => {
  const ledger = await ledgerForTest();
  await expect(
    executePaidCall({
      ledger,
      adapter: new NoLookupSimulatedProvider({
        scenario: { kind: "lost_response" },
      }),
      logicalKey: "logical-large-timeout",
      runId: "run-1",
      request: { prompt: "hello" },
      estimatedCostMicros: 10,
      policy: { mode: "latest" },
      timeoutMs: 2_147_483_648,
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect((await ledger.status()).attempts.size).toBe(0);
});
