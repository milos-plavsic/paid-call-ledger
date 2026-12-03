import { access } from "node:fs/promises";

import { LedgerError } from "../../src/domain/errors.js";
import { PaidCallLedger } from "../../src/ledger.js";
import { FileLedgerStore } from "../../src/store/file-store.js";

const [directory, gate, suffix] = process.argv.slice(2);
if (directory === undefined || gate === undefined || suffix === undefined) {
  process.exitCode = 2;
} else {
  while (true) {
    try {
      await access(gate);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({
      directory,
      lockOptions: { timeoutMs: 5_000, retryMinMs: 1, retryMaxMs: 3 },
    }),
  });
  try {
    await ledger.reserve({
      logicalKey: `logical-${suffix}`,
      runId: `run-${suffix}`,
      estimatedCostMicros: 80,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: `lookup-${suffix}`,
      },
      policy: { mode: "latest" },
    });
    process.stdout.write(JSON.stringify({ ok: true }));
  } catch (error) {
    if (error instanceof LedgerError) {
      process.stdout.write(JSON.stringify({ ok: false, code: error.code }));
    } else {
      throw error;
    }
  }
}
