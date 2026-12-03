import {
  FileLedgerStore,
  type FileStoreFaultStage,
} from "../../src/store/file-store.js";

const [directory, crashStage] = process.argv.slice(2);
if (directory === undefined || crashStage === undefined) {
  process.exitCode = 2;
} else {
  const store = new FileLedgerStore({
    directory,
    faultInjector: (stage) => {
      if (stage === (crashStage as FileStoreFaultStage)) {
        process.exit(91);
      }
    },
  });
  await store.transact(async (transaction) => {
    await transaction.append([
      {
        schemaVersion: 1,
        sequence: 1,
        eventId: "evt_1",
        type: "ledger_initialized",
        recordedAt: "2026-12-03T10:00:00.000Z",
        payload: { ledgerId: "ledger_1", currency: "USD" },
      },
    ]);
  });
  process.exitCode = 3;
}
