import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { executePaidCall } from "../src/executor.js";
import { PaidCallLedger } from "../src/ledger.js";
import {
  LookupSimulatedProvider,
  NoLookupSimulatedProvider,
} from "../src/simulator.js";
import { acquireFileLock } from "../src/store/file-lock.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

async function tempDirectory(label: string): Promise<string> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-acceptance-${label}-${process.pid}-${crypto.randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  cleanup.push(directory);
  return directory;
}

async function initialize(
  directory: string,
  caps = { runCapMicros: 1_000, dayCapMicros: 1_000 },
): Promise<PaidCallLedger> {
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory }),
  });
  await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
  await ledger.configurePolicy({
    ...caps,
    reservationTtlMs: 60_000,
  });
  return ledger;
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await access(path);
      return;
    } catch {
      if (Date.now() >= deadline)
        throw new Error(`Timed out waiting for ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("requested acceptance guarantees", () => {
  it("1. two parallel callers cannot both fit when the day cap fits only one", async () => {
    const directory = await tempDirectory("parallel");
    await initialize(directory, { runCapMicros: 200, dayCapMicros: 100 });
    const gate = join(directory, "start.gate");
    const worker = fileURLToPath(
      new URL("./fixtures/reserve-worker.ts", import.meta.url),
    );
    const run = (suffix: string) =>
      new Promise<{ ok: boolean; code?: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", worker, directory, gate, suffix],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => (stdout += chunk));
        child.stderr.on("data", (chunk: string) => (stderr += chunk));
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code !== 0) return reject(new Error(stderr));
          resolve(JSON.parse(stdout) as { ok: boolean; code?: string });
        });
      });
    const callers = [run("accept-a"), run("accept-b")];
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeFile(gate, "go", "utf8");

    const results = await Promise.all(callers);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(
      results.filter((result) => result.code === "CAP_EXCEEDED"),
    ).toHaveLength(1);
  });

  it.each([
    ["lookup", LookupSimulatedProvider],
    ["no lookup", NoLookupSimulatedProvider],
  ] as const)(
    "2. a lost %s response stays inconclusive and blocks retry until reconciliation",
    async (_kind, Provider) => {
      const directory = await tempDirectory(`lost-${_kind}`);
      const ledger = await initialize(directory);
      const adapter = new Provider({ scenario: { kind: "lost_response" } });
      const result = await executePaidCall({
        ledger,
        adapter,
        logicalKey: "logical-lost",
        runId: "run-1",
        request: { prompt: "hello" },
        estimatedCostMicros: 100,
        policy: { mode: "latest" },
        timeoutMs: 5,
      });
      expect(result.status).toBe("inconclusive");
      await expect(
        ledger.reserve({
          logicalKey: "logical-lost",
          runId: "run-1",
          estimatedCostMicros: 1,
          provider: {
            providerId: "simulated",
            accountScope: "tenant-a",
            lookupKey: "unsafe-retry",
          },
          policy: { mode: "latest" },
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

      const evidenceId = await ledger.recordEvidence({
        attemptId: result.attemptId,
        kind: "transport_log",
        provider: (await ledger.status()).attempts.get(result.attemptId)
          ?.provider,
        reference: "transport-log:no-send",
        digest: createHash("sha256").update("no-send").digest("hex"),
        recordedBy: "operator:alice",
      });
      const retry = await ledger.authorizeAndReserveRetry({
        attemptId: result.attemptId,
        actor: "operator:alice",
        rationale:
          "Explicitly accept a possible double charge while the worker remains live",
        evidenceIds: [evidenceId],
        acceptPossibleDoubleCharge: true,
        reservation: {
          runId: "run-1",
          estimatedCostMicros: 1,
          provider: {
            providerId: "simulated",
            accountScope: "tenant-a",
            lookupKey: "explicit-risky-retry",
          },
          policy: { mode: "latest" },
        },
      });
      expect(retry).toMatchObject({ attemptNumber: 2 });
      expect(
        (await ledger.status()).attempts.get(result.attemptId)?.status,
      ).toBe("INCONCLUSIVE");
    },
  );

  it.each([
    ["lookup", LookupSimulatedProvider],
    ["no lookup", NoLookupSimulatedProvider],
  ] as const)(
    "3. a late %s answer settles the original entry exactly once",
    async (_kind, Provider) => {
      const directory = await tempDirectory(`late-${_kind}`);
      const ledger = await initialize(directory);
      const result = await executePaidCall({
        ledger,
        adapter: new Provider({
          scenario: {
            kind: "late_success",
            delayMs: 40,
            costMicros: 60,
            response: "late",
          },
        }),
        logicalKey: "logical-late",
        runId: "run-1",
        request: { prompt: "hello" },
        estimatedCostMicros: 100,
        policy: { mode: "latest" },
        timeoutMs: 5,
      });
      expect(result.status).toBe("inconclusive");
      const deadline = Date.now() + 5_000;
      let eventCount = 0;
      for (;;) {
        const status = await ledger.status();
        if (status.attempts.get(result.attemptId)?.status === "SETTLED") {
          eventCount = status.eventCount;
          break;
        }
        if (Date.now() >= deadline)
          throw new Error("late settlement timed out");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      const status = await ledger.status();
      expect(status.eventCount).toBe(eventCount);
      expect(status.attempts.get(result.attemptId)?.effectiveCostMicros).toBe(
        60n,
      );
    },
  );

  it("4. editing or deleting any representative line fails verification and names it", async () => {
    for (const mutation of [
      "edit-first",
      "delete-first",
      "delete-middle",
      "delete-final",
    ]) {
      const directory = await tempDirectory(mutation);
      const ledger = await initialize(directory);
      await ledger.configurePolicy({
        runCapMicros: 2_000,
        dayCapMicros: 2_000,
        reservationTtlMs: 60_000,
      });
      const path = join(directory, "ledger.jsonl");
      const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
      let expectedLine: number;
      if (mutation === "edit-first") {
        const first = JSON.parse(lines[0] ?? "{}") as {
          payload: { currency: string };
        };
        first.payload.currency = "EUR";
        lines[0] = JSON.stringify(first);
        expectedLine = 1;
      } else {
        const index =
          mutation === "delete-first"
            ? 0
            : mutation === "delete-middle"
              ? 1
              : 2;
        lines.splice(index, 1);
        expectedLine = index + 1;
      }
      await writeFile(path, `${lines.join("\n")}\n`, "utf8");
      await expect(ledger.verify()).resolves.toMatchObject({
        ok: false,
        line: expectedLine,
      });
    }
  });

  it.each([
    ["lookup", true],
    ["no lookup", false],
  ] as const)(
    "5. a killed worker leaves a %s entry another process can reconcile",
    async (_kind, supportsLookup) => {
      const directory = await tempDirectory(`crash-${_kind}`);
      const ready = join(directory, "ready.json");
      const worker = fileURLToPath(
        new URL("./fixtures/crash-after-dispatch-worker.ts", import.meta.url),
      );
      const child = spawn(
        process.execPath,
        ["--import", "tsx", worker, directory, ready],
        {
          stdio: "ignore",
        },
      );
      await waitForFile(ready);
      const attempt = JSON.parse(await readFile(ready, "utf8")) as {
        attemptId: string;
        lookupKey: string;
        pid: number;
      };
      expect(attempt.pid).toBe(child.pid);
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      const ledger = new PaidCallLedger({
        store: new FileLedgerStore({ directory }),
      });
      await ledger.markInconclusive({
        attemptId: attempt.attemptId,
        reason: "process_handover",
      });
      if (supportsLookup) {
        const adapter = new LookupSimulatedProvider({
          scenario: { kind: "lost_response" },
        });
        adapter.setLookupResult(attempt.lookupKey, {
          kind: "measured",
          costMicros: 70,
          reference: "lookup-after-crash",
        });
        await ledger.reconcileWith({ attemptId: attempt.attemptId, adapter });
      } else {
        const evidenceId = await ledger.recordEvidence({
          attemptId: attempt.attemptId,
          kind: "aggregate_usage",
          reference: "hourly-report",
          digest: createHash("sha256").update("report").digest("hex"),
          recordedBy: "billing-importer",
        });
        await ledger.resolve({
          attemptId: attempt.attemptId,
          decision: {
            outcome: "settled_assumed",
            decidedBy: "operator",
            actor: "operator:alice",
            rationale: "Conservatively assume the dispatched call was charged",
            evidenceIds: [evidenceId],
            costMicros: 100,
          },
        });
      }
      expect(
        (await ledger.status()).attempts.get(attempt.attemptId)?.status,
      ).toBe("SETTLED");
    },
  );

  it.each([
    ["exact", false],
    ["latest", true],
  ] as const)(
    "6. a waiting call in %s mode has an explicit cap-change outcome",
    async (mode, succeeds) => {
      const directory = await tempDirectory(`policy-${mode}`);
      await initialize(directory, { runCapMicros: 100, dayCapMicros: 100 });
      const holder = await acquireFileLock({ directory });
      let signalContended: (() => void) | undefined;
      const contended = new Promise<void>((resolve) => {
        signalContended = resolve;
      });
      let permitRetry: (() => void) | undefined;
      const retryPermitted = new Promise<void>((resolve) => {
        permitRetry = resolve;
      });
      const waiting = new PaidCallLedger({
        store: new FileLedgerStore({
          directory,
          lockOptions: {
            timeoutMs: 2_000,
            contentionWait: async () => {
              signalContended?.();
              await retryPermitted;
            },
          },
        }),
      });
      const reservation = waiting.reserve({
        logicalKey: `logical-${mode}`,
        runId: "run-1",
        estimatedCostMicros: 150,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: `lookup-${mode}`,
        },
        policy:
          mode === "exact"
            ? { mode: "exact", revision: 1 }
            : { mode: "latest" },
      });
      await contended;
      const changer = new PaidCallLedger({
        store: new FileLedgerStore({
          directory,
          lockOptions: { retryMinMs: 1, retryMaxMs: 1, timeoutMs: 2_000 },
        }),
      });
      const change = changer.configurePolicy({
        runCapMicros: 200,
        dayCapMicros: 200,
        reservationTtlMs: 60_000,
      });
      await holder.release();
      await change;
      permitRetry?.();
      if (succeeds) {
        await expect(reservation).resolves.toMatchObject({ policyRevision: 2 });
      } else {
        await expect(reservation).rejects.toMatchObject({
          code: "POLICY_REVISION_MISMATCH",
        });
      }
    },
  );
});
