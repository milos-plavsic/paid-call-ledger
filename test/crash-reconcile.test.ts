import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { access, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { PaidCallLedger } from "../src/ledger.js";
import {
  LookupSimulatedProvider,
  NoLookupSimulatedProvider,
} from "../src/simulator.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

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

describe.each([
  ["lookup", true],
  ["no lookup", false],
] as const)("process handover with %s provider", (_name, supportsLookup) => {
  it("reconciles a call left dispatched when its worker is killed", async () => {
    const directory = join(
      tmpdir(),
      `paid-call-ledger-crash-${process.pid}-${crypto.randomUUID()}`,
    );
    await mkdir(directory, { recursive: true });
    cleanup.push(directory);
    const ready = join(directory, "attempt-ready.json");
    const worker = fileURLToPath(
      new URL("./fixtures/crash-after-dispatch-worker.ts", import.meta.url),
    );
    const child = spawn(
      process.execPath,
      ["--import", "tsx", worker, directory, ready],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    await waitForFile(ready);
    const attempt = JSON.parse(await readFile(ready, "utf8")) as {
      attemptId: string;
      lookupKey: string;
      pid: number;
    };
    expect(attempt.pid).toBe(child.pid);
    child.kill("SIGKILL");
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    expect(stderr).toBe("");

    const ledger = new PaidCallLedger({
      store: new FileLedgerStore({ directory }),
    });
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId)?.status,
    ).toBe("DISPATCHED");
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
        costMicros: 55,
        reference: "handover-lookup",
      });
      await ledger.reconcileWith({ attemptId: attempt.attemptId, adapter });
      expect(
        (await ledger.status()).attempts.get(attempt.attemptId)
          ?.effectiveCostMicros,
      ).toBe(55n);
    } else {
      const adapter = new NoLookupSimulatedProvider({
        scenario: { kind: "lost_response" },
      });
      await expect(
        ledger.reconcileWith({ attemptId: attempt.attemptId, adapter }),
      ).resolves.toEqual({ status: "manual_required" });
      const evidenceId = await ledger.recordEvidence({
        attemptId: attempt.attemptId,
        kind: "aggregate_usage",
        reference: "delayed-hourly-report",
        digest: createHash("sha256").update("report").digest("hex"),
        recordedBy: "billing-importer",
      });
      await ledger.resolve({
        attemptId: attempt.attemptId,
        decision: {
          outcome: "settled_assumed",
          decidedBy: "operator",
          actor: "operator:alice",
          rationale:
            "Assume charged because single-call attribution is unavailable",
          evidenceIds: [evidenceId],
          costMicros: 100,
        },
      });
      expect(
        (await ledger.status()).attempts.get(attempt.attemptId)
          ?.effectiveCostMicros,
      ).toBe(100n);
    }
  });
});
