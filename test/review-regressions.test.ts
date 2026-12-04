import { spawn } from "node:child_process";
import {
  appendFile,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { executePaidCall } from "../src/executor.js";
import { PaidCallLedger } from "../src/ledger.js";
import { LookupSimulatedProvider } from "../src/simulator.js";
import { FileLedgerStore } from "../src/store/file-store.js";
import type { LedgerTransaction } from "../src/store/types.js";

const cleanup: string[] = [];

async function tempDirectory(label: string): Promise<string> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-review-${label}-${process.pid}-${crypto.randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  cleanup.push(directory);
  return directory;
}

async function initialized(
  label: string,
  clock?: () => Date,
): Promise<{ directory: string; ledger: PaidCallLedger }> {
  const directory = await tempDirectory(label);
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({
      directory,
      ...(clock === undefined ? {} : { clock }),
    }),
    ...(clock === undefined ? {} : { clock }),
  });
  await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
  await ledger.configurePolicy({
    runCapMicros: 10_000,
    dayCapMicros: 10_000,
    reservationTtlMs: 10_000,
  });
  return { directory, ledger };
}

async function makeInconclusive(ledger: PaidCallLedger, logicalKey: string) {
  const attempt = await ledger.reserve({
    logicalKey,
    runId: "run-1",
    estimatedCostMicros: 100,
    provider: {
      providerId: "simulated",
      accountScope: "tenant-a",
      lookupKey: `lookup-${logicalKey}-1`,
    },
    policy: { mode: "latest" },
  });
  await ledger.markDispatched({ attemptId: attempt.attemptId });
  await ledger.markInconclusive({
    attemptId: attempt.attemptId,
    reason: "timeout",
  });
  return attempt;
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("independent-review financial regressions", () => {
  it("does not let an older resolution reopen a key with a newer active attempt", async () => {
    const { ledger } = await initialized("older-resolution");
    const first = await makeInconclusive(ledger, "logical-risky");
    const aggregate = await ledger.recordEvidence({
      kind: "aggregate_usage",
      reference: "hourly-report",
      digest: "a".repeat(64),
      recordedBy: "billing-importer",
    });
    const second = await ledger.authorizeAndReserveRetry({
      attemptId: first.attemptId,
      actor: "operator:alice",
      rationale: "Explicitly accept possible duplicate charge",
      evidenceIds: [aggregate],
      acceptPossibleDoubleCharge: true,
      reservation: {
        runId: "run-1",
        estimatedCostMicros: 100,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-logical-risky-2",
        },
        policy: { mode: "latest" },
      },
    });
    await ledger.markDispatched({ attemptId: second.attemptId });
    const proof = await ledger.recordEvidence({
      attemptId: first.attemptId,
      kind: "transport_log",
      provider: first.provider,
      reference: "no-send-proof",
      digest: "b".repeat(64),
      recordedBy: "operator:alice",
    });
    await ledger.resolve({
      attemptId: first.attemptId,
      decision: {
        outcome: "not_sent",
        decidedBy: "operator",
        actor: "operator:alice",
        rationale: "Transport log proves first attempt was not sent",
        evidenceIds: [proof],
        costMicros: 0,
      },
    });

    await expect(
      ledger.reserve({
        logicalKey: "logical-risky",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-logical-risky-3",
        },
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(
      (await ledger.status()).logicalKeys.get("logical-risky"),
    ).toMatchObject({
      latestAttemptNumber: 2,
      reservationPermission: "blocked_active",
    });
  });

  it("requires another explicit authorization after a retry expires while an older attempt is unresolved", async () => {
    let now = new Date("2026-12-04T00:00:00.000Z");
    const { ledger } = await initialized("retry-expiry", () => new Date(now));
    const first = await makeInconclusive(ledger, "logical-expiry");
    const evidenceId = await ledger.recordEvidence({
      kind: "aggregate_usage",
      reference: "hourly-report",
      digest: "c".repeat(64),
      recordedBy: "billing-importer",
    });
    await ledger.authorizeAndReserveRetry({
      attemptId: first.attemptId,
      actor: "operator:alice",
      rationale: "Accept one risky retry",
      evidenceIds: [evidenceId],
      acceptPossibleDoubleCharge: true,
      reservation: {
        runId: "run-1",
        estimatedCostMicros: 100,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-logical-expiry-2",
        },
        policy: { mode: "latest" },
      },
    });
    now = new Date("2026-12-04T00:00:10.001Z");
    await ledger.expire();

    await expect(
      ledger.reserve({
        logicalKey: "logical-expiry",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-logical-expiry-3",
        },
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    await expect(
      ledger.authorizeAndReserveRetry({
        attemptId: first.attemptId,
        actor: "operator:alice",
        rationale: "Explicitly authorize one more risky retry",
        evidenceIds: [evidenceId],
        acceptPossibleDoubleCharge: true,
        reservation: {
          runId: "run-1",
          estimatedCostMicros: 100,
          provider: {
            providerId: "simulated",
            accountScope: "tenant-a",
            lookupKey: "lookup-logical-expiry-3",
          },
          policy: { mode: "latest" },
        },
      }),
    ).resolves.toMatchObject({ attemptNumber: 3 });
  });

  it("does not accept pending lookup evidence as proof of not_sent", async () => {
    const { ledger } = await initialized("pending-proof");
    const attempt = await makeInconclusive(ledger, "logical-pending");
    const adapter = new LookupSimulatedProvider({
      scenario: { kind: "lost_response" },
    });
    adapter.setLookupResult(attempt.provider.lookupKey, {
      kind: "pending",
      reference: "lookup-pending",
    });
    await expect(
      ledger.reconcileWith({ attemptId: attempt.attemptId, adapter }),
    ).resolves.toEqual({ status: "pending" });
    const state = await ledger.status();
    const evidenceId = [...state.evidence.keys()][0];
    expect(evidenceId).toBeDefined();
    await expect(
      ledger.resolve({
        attemptId: attempt.attemptId,
        decision: {
          outcome: "not_sent",
          decidedBy: "provider_lookup",
          actor: "reconciler",
          rationale: "Pending is not proof",
          evidenceIds: [evidenceId ?? "missing"],
          costMicros: 0,
        },
      }),
    ).rejects.toMatchObject({ code: "RECONCILIATION_EVIDENCE_REQUIRED" });
  });

  it("treats malformed lookup and call result kinds as errors, never not_sent", async () => {
    const { ledger } = await initialized("malformed-provider");
    const attempt = await makeInconclusive(ledger, "logical-malformed-lookup");
    const malformedLookup = new LookupSimulatedProvider({
      scenario: { kind: "lost_response" },
    });
    malformedLookup.setLookupResult(attempt.provider.lookupKey, {
      kind: "bogus",
      reference: "bogus",
    } as never);
    await expect(
      ledger.reconcileWith({
        attemptId: attempt.attemptId,
        adapter: malformedLookup,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId)?.status,
    ).toBe("INCONCLUSIVE");

    const malformedCall = {
      providerId: "simulated",
      accountScope: "tenant-a",
      lookupKeyFor: () => "malformed-call-key",
      call: async () => ({ kind: "bogus", reference: "bogus" }) as never,
    };
    const callResult = await executePaidCall({
      ledger,
      adapter: malformedCall,
      logicalKey: "logical-malformed-call",
      runId: "run-1",
      request: {},
      estimatedCostMicros: 10,
      policy: { mode: "latest" },
      timeoutMs: 100,
    });
    expect(callResult.status).toBe("inconclusive");
    expect(
      (await ledger.status()).attempts.get(callResult.attemptId)?.status,
    ).toBe("INCONCLUSIVE");
  });

  it("rejects provider lookup-key reuse across attempts", async () => {
    const { ledger } = await initialized("lookup-unique");
    const first = await ledger.reserve({
      logicalKey: "logical-first",
      runId: "run-1",
      estimatedCostMicros: 10,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "duplicate-provider-key",
      },
      policy: { mode: "latest" },
    });
    await ledger.expire();
    await expect(
      ledger.reserve({
        logicalKey: "logical-second",
        runId: "run-1",
        estimatedCostMicros: 10,
        provider: first.provider,
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("rejects unbound lookup evidence for an attempt", async () => {
    const { ledger } = await initialized("unbound-proof");
    const attempt = await makeInconclusive(ledger, "logical-unbound");
    const evidenceId = await ledger.recordEvidence({
      kind: "provider_lookup",
      verdict: "not_sent",
      reference: "unbound-lookup",
      digest: "d".repeat(64),
      recordedBy: "reconciler",
    });
    await expect(
      ledger.resolve({
        attemptId: attempt.attemptId,
        decision: {
          outcome: "not_sent",
          decidedBy: "provider_lookup",
          actor: "reconciler",
          rationale: "Unbound evidence must not release exposure",
          evidenceIds: [evidenceId],
          costMicros: 0,
        },
      }),
    ).rejects.toMatchObject({ code: "RECONCILIATION_EVIDENCE_REQUIRED" });
  });
});

describe("independent-review storage regressions", () => {
  it("revokes a retained transaction after the callback returns", async () => {
    const directory = await tempDirectory("retained-transaction");
    const store = new FileLedgerStore({ directory });
    let retained: LedgerTransaction | undefined;
    await store.transact(async (transaction) => {
      retained = transaction;
    });

    await expect(
      retained?.append([
        {
          schemaVersion: 1,
          sequence: 1,
          eventId: "evt_late",
          type: "ledger_initialized",
          recordedAt: "2026-12-04T00:00:00.000Z",
          payload: { ledgerId: "ledger_1", currency: "USD" },
        },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("recovers a torn first initialization and still permits initialization", async () => {
    const directory = await tempDirectory("genesis-recovery");
    const store = new FileLedgerStore({
      directory,
      clock: () => new Date("2026-12-04T00:00:00.000Z"),
    });
    await store.transact(async () => undefined);
    await appendFile(join(directory, "ledger.jsonl"), '{"partial":', "utf8");
    await store.transact(async () => undefined);

    const ledger = new PaidCallLedger({ store });
    await expect(
      ledger.initialize({ ledgerId: "ledger_1", currency: "USD" }),
    ).resolves.toBeUndefined();
    expect((await ledger.status()).ledgerId).toBe("ledger_1");
  });

  it("status never repairs or rewrites a partial log", async () => {
    const { directory, ledger } = await initialized("read-only-status");
    await appendFile(join(directory, "ledger.jsonl"), '{"partial":', "utf8");
    const before = await readFile(join(directory, "ledger.jsonl"));

    await expect(ledger.status()).rejects.toMatchObject({
      code: "INTEGRITY_ERROR",
    });
    expect(await readFile(join(directory, "ledger.jsonl"))).toEqual(before);
  });

  it("detects removal of a default-valued hashed field", async () => {
    const { directory, ledger } = await initialized("required-hash-field");
    await ledger.reserve({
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
    const path = join(directory, "ledger.jsonl");
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    const reservation = JSON.parse(lines[2] ?? "{}") as {
      payload: { attemptNumber?: number };
    };
    delete reservation.payload.attemptNumber;
    lines[2] = JSON.stringify(reservation);
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");

    await expect(ledger.verify()).resolves.toMatchObject({
      ok: false,
      line: 3,
    });
  });

  it("reports an earlier hash edit before a later malformed JSON line", async () => {
    const { directory, ledger } = await initialized("first-damage");
    const path = join(directory, "ledger.jsonl");
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    const first = JSON.parse(lines[0] ?? "{}") as {
      payload: { currency: string };
    };
    first.payload.currency = "EUR";
    lines[0] = JSON.stringify(first);
    lines[1] = "{malformed";
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");

    await expect(ledger.verify()).resolves.toMatchObject({
      ok: false,
      line: 1,
    });
  });
});

describe("independent-review executor and packaging regressions", () => {
  it("settles a success whose application response contains bigint", async () => {
    const { ledger } = await initialized("bigint-response");
    const result = await executePaidCall({
      ledger,
      adapter: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKeyFor: () => "bigint-response-key",
        call: async () => ({
          kind: "success" as const,
          response: { value: 1n },
          costMicros: 25,
          reference: "bigint-result",
        }),
      },
      logicalKey: "logical-bigint",
      runId: "run-1",
      request: {},
      estimatedCostMicros: 100,
      policy: { mode: "latest" },
      timeoutMs: 100,
    });
    expect(result.status).toBe("settled");
    expect(
      (await ledger.status()).attempts.get(result.attemptId)
        ?.effectiveCostMicros,
    ).toBe(25n);
  });

  it("turns a synchronous adapter throw into an inconclusive attempt", async () => {
    const { ledger } = await initialized("sync-throw");
    const result = await executePaidCall({
      ledger,
      adapter: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKeyFor: () => "sync-throw-key",
        call: () => {
          throw new Error("sync adapter failure");
        },
      },
      logicalKey: "logical-sync-throw",
      runId: "run-1",
      request: {},
      estimatedCostMicros: 10,
      policy: { mode: "latest" },
      timeoutMs: 100,
    });
    expect(result.status).toBe("inconclusive");
  });

  it("rejects invalid timeout before reserving", async () => {
    const { ledger } = await initialized("invalid-timeout");
    await expect(
      executePaidCall({
        ledger,
        adapter: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKeyFor: () => "invalid-timeout-key",
          call: async () => ({
            kind: "success" as const,
            response: "unused",
            costMicros: 1,
            reference: "unused",
          }),
        },
        logicalKey: "logical-invalid-timeout",
        runId: "run-1",
        request: {},
        estimatedCostMicros: 10,
        policy: { mode: "latest" },
        timeoutMs: Number.NaN,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect((await ledger.status()).attempts.size).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "runs the packaged CLI through a symlink",
    async () => {
      const directory = await tempDirectory("cli-symlink");
      const target = join(process.cwd(), "dist", "bin.js");
      const link = join(directory, "paid-call-ledger");
      await symlink(target, link, "file");
      const output = await new Promise<{ code: number | null; stdout: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [link, "--help"], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => (stdout += chunk));
          child.once("error", reject);
          child.once("exit", (code) => resolve({ code, stdout }));
        },
      );
      expect(output.code).toBe(0);
      expect(output.stdout).toContain("paid-call-ledger status");
    },
  );
});
