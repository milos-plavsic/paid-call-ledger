import { createHash } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LedgerError } from "../src/domain/errors.js";
import { PaidCallLedger } from "../src/ledger.js";
import {
  LookupSimulatedProvider,
  NoLookupSimulatedProvider,
} from "../src/simulator.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("evidence-backed reconciliation", () => {
  let ledger: PaidCallLedger;

  beforeEach(async () => {
    const directory = join(
      tmpdir(),
      `paid-call-ledger-reconcile-${process.pid}-${crypto.randomUUID()}`,
    );
    await mkdir(directory, { recursive: true });
    cleanup.push(directory);
    ledger = new PaidCallLedger({ store: new FileLedgerStore({ directory }) });
    await ledger.initialize({ ledgerId: "ledger_1", currency: "USD" });
    await ledger.configurePolicy({
      runCapMicros: 1_000,
      dayCapMicros: 1_000,
      reservationTtlMs: 60_000,
    });
  });

  async function inconclusive(logicalKey = "logical-1") {
    const attempt = await ledger.reserve({
      logicalKey,
      runId: "run-1",
      estimatedCostMicros: 100,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: `lookup-${logicalKey}`,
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

  it("records an aggregate report without resolving a single attempt", async () => {
    const attempt = await inconclusive();
    await ledger.recordEvidence({
      evidenceId: "ev_aggregate",
      kind: "aggregate_usage",
      windowStart: "2026-12-03T09:00:00.000Z",
      windowEnd: "2026-12-03T10:00:00.000Z",
      reference: "billing-export:hour-10",
      digest: digest("aggregate"),
      recordedBy: "billing-importer",
    });

    expect(
      (await ledger.status()).attempts.get(attempt.attemptId),
    ).toMatchObject({
      status: "INCONCLUSIVE",
      effectiveCostMicros: 100n,
    });
  });

  it("refuses to call aggregate evidence a measured settlement", async () => {
    const attempt = await inconclusive();
    await ledger.recordEvidence({
      evidenceId: "ev_aggregate",
      kind: "aggregate_usage",
      reference: "billing-export:hour-10",
      digest: digest("aggregate"),
      recordedBy: "billing-importer",
    });

    await expect(
      ledger.resolve({
        attemptId: attempt.attemptId,
        decision: {
          outcome: "settled_measured",
          decidedBy: "operator",
          actor: "operator:alice",
          rationale: "Cannot attribute aggregate usage exactly",
          evidenceIds: ["ev_aggregate"],
          costMicros: 80,
        },
      }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "RECONCILIATION_EVIDENCE_REQUIRED",
    });
  });

  it("rejects provider verdicts on operator transport evidence", async () => {
    const attempt = await inconclusive("logical-transport-verdict");
    await expect(
      ledger.recordEvidence({
        attemptId: attempt.attemptId,
        kind: "transport_log",
        provider: attempt.provider,
        verdict: "pending",
        reference: "transport-pending",
        digest: digest("transport-pending"),
        recordedBy: "operator:alice",
      }),
    ).rejects.toThrow("Only provider result evidence may carry a verdict");
  });

  it("requires an explicit inconclusive fence before automatic lookup", async () => {
    const attempt = await ledger.reserve({
      logicalKey: "logical-lookup-race",
      runId: "run-1",
      estimatedCostMicros: 30,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "lookup-race",
      },
      policy: { mode: "latest" },
    });
    await ledger.markDispatched({ attemptId: attempt.attemptId });
    let lookupCalled = false;
    const adapter = {
      providerId: "simulated",
      accountScope: "tenant-a",
      lookupKeyFor: () => "unused",
      call: async () => ({
        kind: "not_sent" as const,
        reference: "unused",
        reason: "unused",
      }),
      lookup: async () => {
        lookupCalled = true;
        return { kind: "not_sent" as const, reference: "lookup-not-sent" };
      },
    };
    await expect(
      ledger.reconcileWith({ attemptId: attempt.attemptId, adapter }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(lookupCalled).toBe(false);
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId),
    ).toMatchObject({
      status: "DISPATCHED",
      effectiveCostMicros: 30n,
    });
  });

  it("settles assumed only at the reservation and remains charged", async () => {
    const attempt = await inconclusive();
    await ledger.recordEvidence({
      evidenceId: "ev_aggregate",
      kind: "aggregate_usage",
      reference: "billing-export:hour-10",
      digest: digest("aggregate"),
      recordedBy: "billing-importer",
    });

    const resolved = await ledger.resolve({
      attemptId: attempt.attemptId,
      decision: {
        outcome: "settled_assumed",
        decidedBy: "operator",
        actor: "operator:alice",
        rationale: "Conservatively assume this request was charged",
        evidenceIds: ["ev_aggregate"],
        costMicros: 100,
      },
    });
    expect(resolved).toMatchObject({
      status: "SETTLED",
      effectiveCostMicros: 100n,
    });
    await expect(
      ledger.reserve({
        logicalKey: "logical-1",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "retry-without-authorization",
        },
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("requires non-aggregate proof for an operator not_sent decision", async () => {
    const attempt = await ledger.reserve({
      logicalKey: "logical-not-sent",
      runId: "run-1",
      estimatedCostMicros: 100,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "lookup-logical-not-sent",
      },
      policy: { mode: "latest" },
    });
    await ledger.recordEvidence({
      evidenceId: "ev_aggregate",
      kind: "aggregate_usage",
      reference: "billing-export:hour-10",
      digest: digest("aggregate"),
      recordedBy: "billing-importer",
    });
    const decision = {
      outcome: "not_sent" as const,
      decidedBy: "operator" as const,
      actor: "operator:alice",
      rationale: "Transport trace reviewed",
      evidenceIds: ["ev_aggregate"],
      costMicros: 0 as const,
    };
    await expect(
      ledger.resolve({ attemptId: attempt.attemptId, decision }),
    ).rejects.toMatchObject({ code: "RECONCILIATION_EVIDENCE_REQUIRED" });

    await ledger.recordEvidence({
      evidenceId: "ev_transport",
      attemptId: attempt.attemptId,
      kind: "transport_log",
      provider: attempt.provider,
      reference: "transport-log:no-socket-opened",
      digest: digest("no socket"),
      recordedBy: "operator:alice",
    });
    const resolved = await ledger.resolve({
      attemptId: attempt.attemptId,
      decision: { ...decision, evidenceIds: ["ev_transport"] },
    });
    expect(resolved.effectiveCostMicros).toBe(0n);

    await expect(
      ledger.reserve({
        logicalKey: "logical-not-sent",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-safe-retry",
        },
        policy: { mode: "latest" },
      }),
    ).resolves.toMatchObject({ attemptNumber: 2 });
  });

  it("refuses operator not_sent while the timed-out dispatch owner is live", async () => {
    const attempt = await inconclusive("logical-live-dispatch");
    await ledger.recordEvidence({
      evidenceId: "ev_live_transport",
      attemptId: attempt.attemptId,
      kind: "transport_log",
      provider: attempt.provider,
      reference: "transport-log:no-socket-observed",
      digest: digest("live transport"),
      recordedBy: "operator:alice",
    });

    await expect(
      ledger.resolve({
        attemptId: attempt.attemptId,
        decision: {
          outcome: "not_sent",
          decidedBy: "operator",
          actor: "operator:alice",
          rationale: "A live worker could still send after this observation",
          evidenceIds: ["ev_live_transport"],
          costMicros: 0,
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId),
    ).toMatchObject({ status: "INCONCLUSIVE", effectiveCostMicros: 100n });
  });

  it("allows a fenced handover after timeout once the dispatch owner exits", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
    const ownerPid = child.pid;
    if (ownerPid === undefined) throw new Error("child PID was unavailable");
    await once(child, "exit");
    const attempt = await ledger.reserve({
      logicalKey: "logical-timeout-handover",
      runId: "run-1",
      estimatedCostMicros: 100,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: "lookup-timeout-handover",
      },
      policy: { mode: "latest" },
    });
    await ledger.store.transact(async (transaction) => {
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: "evt_dead_dispatch",
          type: "call_dispatched",
          recordedAt: new Date().toISOString(),
          payload: { attemptId: attempt.attemptId, ownerPid },
        },
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 2,
          eventId: "evt_dead_timeout",
          type: "call_inconclusive",
          recordedAt: new Date().toISOString(),
          payload: { attemptId: attempt.attemptId, reason: "timeout" },
        },
      ]);
    });

    await ledger.markInconclusive({
      attemptId: attempt.attemptId,
      reason: "process_handover",
    });
    const proof = await ledger.recordEvidence({
      attemptId: attempt.attemptId,
      kind: "transport_log",
      provider: attempt.provider,
      reference: "transport-log:no-send-after-worker-exit",
      digest: digest("dead owner no send"),
      recordedBy: "operator:alice",
    });
    await ledger.resolve({
      attemptId: attempt.attemptId,
      decision: {
        outcome: "not_sent",
        decidedBy: "operator",
        actor: "operator:alice",
        rationale: "Exited owner and transport log prove no send",
        evidenceIds: [proof],
        costMicros: 0,
      },
    });
    await expect(
      ledger.reserve({
        logicalKey: "logical-timeout-handover",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-timeout-handover-retry",
        },
        policy: { mode: "latest" },
      }),
    ).resolves.toMatchObject({ attemptNumber: 2 });
  });

  it("refuses evidence bound to a different provider account", async () => {
    const attempt = await inconclusive();
    await ledger.recordEvidence({
      evidenceId: "ev_wrong_account",
      attemptId: attempt.attemptId,
      kind: "provider_lookup",
      provider: { ...attempt.provider, accountScope: "tenant-b" },
      measuredCostMicros: 50,
      verdict: "measured",
      reference: "lookup-result",
      digest: digest("lookup"),
      recordedBy: "reconciler",
    });

    await expect(
      ledger.resolve({
        attemptId: attempt.attemptId,
        decision: {
          outcome: "settled_measured",
          decidedBy: "provider_lookup",
          actor: "reconciler",
          rationale: "Lookup returned measured usage",
          evidenceIds: ["ev_wrong_account"],
          costMicros: 50,
        },
      }),
    ).rejects.toMatchObject({ code: "RECONCILIATION_EVIDENCE_REQUIRED" });
  });

  it("makes identical resolution idempotent and rejects a conflicting second result", async () => {
    const attempt = await inconclusive();
    await ledger.recordEvidence({
      evidenceId: "ev_usage",
      attemptId: attempt.attemptId,
      kind: "late_response",
      provider: attempt.provider,
      measuredCostMicros: 40,
      verdict: "measured",
      reference: "late-response",
      digest: digest("late"),
      recordedBy: "executor",
    });
    const decision = {
      outcome: "settled_measured" as const,
      decidedBy: "late_response" as const,
      actor: "executor",
      rationale: "Late response included usage",
      evidenceIds: ["ev_usage"],
      costMicros: 40,
    };
    await ledger.resolve({ attemptId: attempt.attemptId, decision });
    const eventCount = (await ledger.status()).eventCount;

    await ledger.resolve({ attemptId: attempt.attemptId, decision });
    expect((await ledger.status()).eventCount).toBe(eventCount);
    await expect(
      ledger.resolve({
        attemptId: attempt.attemptId,
        decision: { ...decision, costMicros: 41 },
      }),
    ).rejects.toMatchObject({ code: "CONFLICTING_RESOLUTION" });
  });

  it("treats omitted and explicit zero not_sent costs as the same decision", async () => {
    const attempt = await inconclusive();
    await ledger.recordEvidence({
      evidenceId: "ev_not_sent_idempotent",
      attemptId: attempt.attemptId,
      kind: "late_response",
      provider: attempt.provider,
      verdict: "not_sent",
      reference: "request never left the process",
      digest: digest("not-sent-idempotent"),
      recordedBy: "adapter",
    });
    const base = {
      outcome: "not_sent" as const,
      decidedBy: "late_response" as const,
      actor: "adapter",
      rationale: "Late transport result proves no request was sent",
      evidenceIds: ["ev_not_sent_idempotent"],
    };
    await ledger.resolve({ attemptId: attempt.attemptId, decision: base });
    const eventCount = (await ledger.status()).eventCount;

    await ledger.resolve({
      attemptId: attempt.attemptId,
      decision: { ...base, costMicros: 0 },
    });
    expect((await ledger.status()).eventCount).toBe(eventCount);
  });

  it("rejects reuse of an evidence ID with different window metadata", async () => {
    await ledger.recordEvidence({
      evidenceId: "ev_window",
      kind: "aggregate_usage",
      windowStart: "2026-12-03T10:00:00.000Z",
      windowEnd: "2026-12-03T11:00:00.000Z",
      reference: "billing-hour",
      digest: digest("window"),
      recordedBy: "billing-importer",
    });
    await expect(
      ledger.recordEvidence({
        evidenceId: "ev_window",
        kind: "aggregate_usage",
        windowStart: "2026-12-03T09:00:00.000Z",
        windowEnd: "2026-12-03T11:00:00.000Z",
        reference: "billing-hour",
        digest: digest("window"),
        recordedBy: "billing-importer",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("automatically reconciles measured lookup and validates adapter identity", async () => {
    const attempt = await inconclusive();
    const adapter = new LookupSimulatedProvider({
      scenario: { kind: "lost_response" },
    });
    adapter.setLookupResult(attempt.provider.lookupKey, {
      kind: "measured",
      costMicros: 65,
      reference: "provider-lookup:65",
    });

    await expect(
      ledger.reconcileWith({ attemptId: attempt.attemptId, adapter }),
    ).resolves.toMatchObject({
      status: "resolved",
      outcome: "settled_measured",
    });
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId)
        ?.effectiveCostMicros,
    ).toBe(65n);
    const eventCount = (await ledger.status()).eventCount;
    await expect(
      ledger.reconcileWith({ attemptId: attempt.attemptId, adapter }),
    ).resolves.toMatchObject({
      status: "resolved",
      outcome: "settled_measured",
    });
    expect((await ledger.status()).eventCount).toBe(eventCount);
  });

  it("derives distinct lookup evidence IDs for lone-surrogate attempt IDs", async () => {
    const directory = join(
      tmpdir(),
      `paid-call-ledger-reconcile-unicode-${process.pid}-${crypto.randomUUID()}`,
    );
    await mkdir(directory, { recursive: true });
    cleanup.push(directory);
    const attemptIds = ["\ud800", "\ud801"];
    let sequence = 0;
    const unicodeLedger = new PaidCallLedger({
      store: new FileLedgerStore({ directory }),
      idFactory: (prefix) =>
        prefix === "att"
          ? (attemptIds.shift() ?? `att_${++sequence}`)
          : `${prefix}_${++sequence}_${crypto.randomUUID()}`,
    });
    await unicodeLedger.initialize({ ledgerId: "ledger_1", currency: "USD" });
    await unicodeLedger.configurePolicy({
      runCapMicros: 1_000,
      dayCapMicros: 1_000,
      reservationTtlMs: 60_000,
    });
    const attempts = [];
    for (const logicalKey of ["unicode-a", "unicode-b"]) {
      const attempt = await unicodeLedger.reserve({
        logicalKey,
        runId: "run-1",
        estimatedCostMicros: 100,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: `lookup-${logicalKey}`,
        },
        policy: { mode: "latest" },
      });
      await unicodeLedger.markDispatched({ attemptId: attempt.attemptId });
      await unicodeLedger.markInconclusive({
        attemptId: attempt.attemptId,
        reason: "timeout",
      });
      attempts.push(attempt);
    }
    const adapter = new LookupSimulatedProvider({
      scenario: { kind: "lost_response" },
    });
    for (const attempt of attempts) {
      adapter.setLookupResult(attempt.provider.lookupKey, {
        kind: "measured",
        costMicros: 65,
        reference: "shared-billing-reference",
      });
      await expect(
        unicodeLedger.reconcileWith({
          attemptId: attempt.attemptId,
          adapter,
        }),
      ).resolves.toMatchObject({
        status: "resolved",
        outcome: "settled_measured",
      });
    }

    const state = await unicodeLedger.status();
    expect(
      [...state.attempts.values()].map((attempt) => attempt.status),
    ).toEqual(["SETTLED", "SETTLED"]);
    expect(state.evidence.size).toBe(2);
  });

  it("makes concurrent identical lookup reconciliation idempotent", async () => {
    const attempt = await inconclusive("logical-concurrent-lookup");
    let lookupCalls = 0;
    let signalBothStarted: (() => void) | undefined;
    const bothStarted = new Promise<void>((resolve) => {
      signalBothStarted = resolve;
    });
    let releaseLookups: (() => void) | undefined;
    const lookupsReleased = new Promise<void>((resolve) => {
      releaseLookups = resolve;
    });
    const adapter = {
      providerId: "simulated",
      accountScope: "tenant-a",
      lookupKeyFor: () => "unused",
      call: async () => ({
        kind: "not_sent" as const,
        reference: "unused",
        reason: "unused",
      }),
      lookup: async () => {
        lookupCalls += 1;
        if (lookupCalls === 2) signalBothStarted?.();
        await lookupsReleased;
        return {
          kind: "measured" as const,
          costMicros: 45,
          reference: "concurrent-lookup",
        };
      },
    };
    const first = ledger.reconcileWith({
      attemptId: attempt.attemptId,
      adapter,
    });
    const second = ledger.reconcileWith({
      attemptId: attempt.attemptId,
      adapter,
    });
    await bothStarted;
    releaseLookups?.();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: "resolved", outcome: "settled_measured" },
      { status: "resolved", outcome: "settled_measured" },
    ]);
    expect(
      (await ledger.status()).attempts.get(attempt.attemptId),
    ).toMatchObject({
      status: "SETTLED",
      effectiveCostMicros: 45n,
    });
  });

  it("requires manual evidence when the adapter has no lookup capability", async () => {
    const attempt = await inconclusive();
    const adapter = new NoLookupSimulatedProvider({
      scenario: { kind: "lost_response" },
    });

    await expect(
      ledger.reconcileWith({ attemptId: attempt.attemptId, adapter }),
    ).resolves.toEqual({ status: "manual_required" });
  });

  it("authorizes and consumes exactly one possible-double-charge retry", async () => {
    const attempt = await inconclusive("logical-risky");
    await ledger.recordEvidence({
      evidenceId: "ev_aggregate",
      kind: "aggregate_usage",
      reference: "billing-export:hour-10",
      digest: digest("aggregate"),
      recordedBy: "billing-importer",
    });

    const retry = await ledger.authorizeAndReserveRetry({
      attemptId: attempt.attemptId,
      actor: "operator:alice",
      rationale: "User explicitly accepted a possible duplicate charge",
      evidenceIds: ["ev_aggregate"],
      acceptPossibleDoubleCharge: true,
      reservation: {
        runId: "run-1",
        estimatedCostMicros: 100,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-retry-2",
        },
        policy: { mode: "latest" },
      },
    });
    expect(retry).toMatchObject({
      logicalKey: "logical-risky",
      attemptNumber: 2,
    });
    expect((await ledger.status()).currentDayExposureMicros).toBe(200n);

    await expect(
      ledger.reserve({
        logicalKey: "logical-risky",
        runId: "run-1",
        estimatedCostMicros: 1,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "lookup-retry-3",
        },
        policy: { mode: "latest" },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});
