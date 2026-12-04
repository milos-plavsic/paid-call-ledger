import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { PaidCallLedger } from "../src/ledger.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

async function fixture(): Promise<{
  directory: string;
  ledger: PaidCallLedger;
}> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-cli-${process.pid}-${crypto.randomUUID()}`,
  );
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
  return { directory, ledger };
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function invoke(args: string[]) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(args, {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { exitCode, stdout, stderr };
}

describe("paid-call-ledger CLI", () => {
  it("prints concise help", async () => {
    const result = await invoke(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "paid-call-ledger status --ledger <directory>",
    );
    expect(result.stderr).toBe("");
  });

  it("emits deterministic JSON status", async () => {
    const { directory, ledger } = await fixture();
    await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 25,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "lookup-1",
      },
      policy: { mode: "latest" },
    });

    const result = await invoke(["status", "--ledger", directory]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ledgerId: "ledger_1",
      currency: "USD",
      currentDayExposureMicros: "25",
      runExposureMicros: { "run-1": "25" },
    });
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stderr).toBe("");
  });

  it("returns usage exit code 2 for missing required arguments", async () => {
    const result = await invoke(["status"]);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ code: "CLI_USAGE" });
  });

  it("returns integrity exit code 3 and the damaged line", async () => {
    const { directory } = await fixture();
    const path = join(directory, "ledger.jsonl");
    const lines = (await readFile(path, "utf8")).split("\n");
    const first = JSON.parse(lines[0] ?? "{}") as {
      payload: { currency: string };
    };
    first.payload.currency = "EUR";
    lines[0] = JSON.stringify(first);
    await writeFile(path, lines.join("\n"), "utf8");

    const result = await invoke(["verify", "--ledger", directory]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: "INTEGRITY_ERROR",
      line: 1,
    });
  });

  it("reports the reservations it expired", async () => {
    let now = new Date("2026-12-03T10:00:00.000Z");
    const directory = join(
      tmpdir(),
      `paid-call-ledger-cli-${process.pid}-${crypto.randomUUID()}`,
    );
    cleanup.push(directory);
    const ledger = new PaidCallLedger({
      store: new FileLedgerStore({ directory, clock: () => new Date(now) }),
      clock: () => new Date(now),
    });
    await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
    await ledger.configurePolicy({
      runCapMicros: 100,
      dayCapMicros: 100,
      reservationTtlMs: 1,
    });
    const attempt = await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "lookup-1",
      },
      policy: { mode: "latest" },
    });
    now = new Date("2026-12-03T10:00:00.002Z");

    const result = await invoke([
      "expire",
      "--ledger",
      directory,
      "--now",
      now.toISOString(),
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      expiredAttemptIds: [attempt.attemptId],
    });
  });

  it("validates manual reconciliation evidence instead of accepting aggregate not_sent", async () => {
    const { directory, ledger } = await fixture();
    const attempt = await ledger.reserve({
      logicalKey: "logical-1",
      runId: "run-1",
      estimatedCostMicros: 25,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "lookup-1",
      },
      policy: { mode: "latest" },
    });
    await ledger.markDispatched({ attemptId: attempt.attemptId });
    await ledger.markInconclusive({
      attemptId: attempt.attemptId,
      reason: "timeout",
    });

    const result = await invoke([
      "reconcile",
      "--ledger",
      directory,
      "--attempt-id",
      attempt.attemptId,
      "--outcome",
      "not_sent",
      "--actor",
      "operator:alice",
      "--rationale",
      "Reviewed aggregate report",
      "--evidence-kind",
      "aggregate_usage",
      "--evidence-reference",
      "billing-report",
      "--evidence-digest",
      "a".repeat(64),
    ]);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: "CLI_USAGE",
    });
  });

  it.each([
    ["nonzero cost", "transport_log", "7"],
    ["provider lookup evidence", "provider_lookup", "0"],
  ] as const)(
    "rejects incompatible not_sent flags before recording %s",
    async (_case, evidenceKind, cost) => {
      const { directory, ledger } = await fixture();
      const attempt = await ledger.reserve({
        logicalKey: `logical-${evidenceKind}`,
        runId: "run-1",
        estimatedCostMicros: 25,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: `lookup-${evidenceKind}`,
        },
        policy: { mode: "latest" },
      });
      const before = (await ledger.status()).eventCount;

      const result = await invoke([
        "reconcile",
        "--ledger",
        directory,
        "--attempt-id",
        attempt.attemptId,
        "--outcome",
        "not_sent",
        "--actor",
        "operator:alice",
        "--rationale",
        "Manual review",
        "--evidence-kind",
        evidenceKind,
        "--evidence-reference",
        "manual-evidence",
        "--evidence-digest",
        "b".repeat(64),
        "--cost-micros",
        cost,
      ]);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr)).toMatchObject({ code: "CLI_USAGE" });
      expect((await ledger.status()).eventCount).toBe(before);
    },
  );

  it.each([
    ["empty rationale", "", "25"],
    ["mismatched assumed cost", "Assume charged", "24"],
  ] as const)(
    "validates the complete manual decision before recording %s",
    async (_case, rationale, cost) => {
      const { directory, ledger } = await fixture();
      const attempt = await ledger.reserve({
        logicalKey: `logical-${cost}-${rationale.length}`,
        runId: "run-1",
        estimatedCostMicros: 25,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: `lookup-${cost}-${rationale.length}`,
        },
        policy: { mode: "latest" },
      });
      const before = (await ledger.status()).eventCount;

      const result = await invoke([
        "reconcile",
        "--ledger",
        directory,
        "--attempt-id",
        attempt.attemptId,
        "--outcome",
        "settled_assumed",
        "--actor",
        "operator:alice",
        "--rationale",
        rationale,
        "--evidence-kind",
        "aggregate_usage",
        "--evidence-reference",
        "billing-window",
        "--evidence-digest",
        "c".repeat(64),
        "--cost-micros",
        cost,
      ]);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr)).toMatchObject({ code: "CLI_USAGE" });
      expect((await ledger.status()).eventCount).toBe(before);
    },
  );

  it("makes an identical manual reconciliation retry idempotent", async () => {
    const { directory, ledger } = await fixture();
    const attempt = await ledger.reserve({
      logicalKey: "logical-cli-retry",
      runId: "run-1",
      estimatedCostMicros: 25,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "lookup-cli-retry",
      },
      policy: { mode: "latest" },
    });
    await ledger.markDispatched({ attemptId: attempt.attemptId });
    await ledger.markInconclusive({
      attemptId: attempt.attemptId,
      reason: "timeout",
    });
    const args = [
      "reconcile",
      "--ledger",
      directory,
      "--attempt-id",
      attempt.attemptId,
      "--outcome",
      "settled_assumed",
      "--actor",
      "operator:alice",
      "--rationale",
      "Assume the unresolved call was charged",
      "--evidence-kind",
      "aggregate_usage",
      "--evidence-reference",
      "billing-report",
      "--evidence-digest",
      "b".repeat(64),
    ];

    expect((await invoke(args)).exitCode).toBe(0);
    const eventCount = (await ledger.status()).eventCount;
    expect((await invoke(args)).exitCode).toBe(0);
    expect((await ledger.status()).eventCount).toBe(eventCount);
  });
});
