import { spawn } from "node:child_process";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { PaidCallLedger } from "../src/ledger.js";
import { acquireFileLock } from "../src/store/file-lock.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-parallel-${process.pid}-${crypto.randomUUID()}`,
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

async function initializedLedger(directory: string): Promise<PaidCallLedger> {
  let id = 0;
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory }),
    idFactory: (prefix) => `${prefix}_setup_${++id}`,
  });
  await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
  await ledger.configurePolicy({
    runCapMicros: 200,
    dayCapMicros: 100,
    reservationTtlMs: 60_000,
  });
  return ledger;
}

async function waitForLockContenders(
  directory: string,
  expectedCount: number,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (
      (await readdir(directory)).filter((name) =>
        name.startsWith(".ledger.lock.stage-"),
      ).length >= expectedCount
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("reservation never reached the ledger lock");
}

describe("cross-process cap transactions", () => {
  it("allows exactly one of two callers when the day cap fits only one", async () => {
    const directory = await tempDirectory();
    await initializedLedger(directory);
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
          if (code !== 0) {
            reject(new Error(`worker ${suffix} exited ${code}: ${stderr}`));
            return;
          }
          resolve(JSON.parse(stdout.trim()) as { ok: boolean; code?: string });
        });
      });

    const first = run("a");
    const second = run("b");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeFile(gate, "go", "utf8");
    const outcomes = await Promise.all([first, second]);

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([
      { ok: false, code: "CAP_EXCEEDED" },
    ]);
    expect(
      (await new FileLedgerStore({ directory }).read()).attempts.size,
    ).toBe(1);
  });
});

describe("policy changes while a reservation waits for the lock", () => {
  it.each([
    ["exact", false, "POLICY_REVISION_MISMATCH"],
    ["latest", true, undefined],
  ] as const)(
    "%s mode is %s after revision changes first",
    async (mode, succeeds, errorCode) => {
      const directory = await tempDirectory();
      await initializedLedger(directory);
      const holder = await acquireFileLock({ directory });
      const slowStore = new FileLedgerStore({
        directory,
        lockOptions: {
          retryMinMs: 200,
          retryMaxMs: 200,
          timeoutMs: 2_000,
        },
      });
      const waiting = new PaidCallLedger({ store: slowStore });
      const reservation = waiting.reserve({
        logicalKey: `waiting-${mode}`,
        runId: "run-waiting",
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
      await waitForLockContenders(directory, 1);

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
      await waitForLockContenders(directory, 2);
      await holder.release();
      await change;

      if (succeeds) {
        await expect(reservation).resolves.toMatchObject({ policyRevision: 2 });
      } else {
        await expect(reservation).rejects.toMatchObject({ code: errorCode });
      }
    },
    10_000,
  );
});
