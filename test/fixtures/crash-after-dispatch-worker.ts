import { rename, writeFile } from "node:fs/promises";

import { PaidCallLedger } from "../../src/ledger.js";
import { FileLedgerStore } from "../../src/store/file-store.js";

const [directory, ready] = process.argv.slice(2);
if (directory === undefined || ready === undefined) {
  process.exitCode = 2;
} else {
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory }),
  });
  await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
  await ledger.configurePolicy({
    runCapMicros: 1_000,
    dayCapMicros: 1_000,
    reservationTtlMs: 60_000,
  });
  const lookupKey = "simulated:handover-attempt";
  const attempt = await ledger.reserve({
    logicalKey: "logical-handover",
    runId: "run-handover",
    estimatedCostMicros: 100,
    provider: {
      providerId: "simulated",
      accountScope: "tenant-a",
      lookupKey,
    },
    policy: { mode: "latest" },
  });
  await ledger.markDispatched({ attemptId: attempt.attemptId });
  const temporaryReady = `${ready}.tmp-${process.pid}`;
  await writeFile(
    temporaryReady,
    JSON.stringify({
      attemptId: attempt.attemptId,
      lookupKey,
      pid: process.pid,
    }),
    "utf8",
  );
  await rename(temporaryReady, ready);
  setInterval(() => undefined, 1_000);
}
