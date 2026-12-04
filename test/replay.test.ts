import { describe, expect, it } from "vitest";

import { LedgerError } from "../src/domain/errors.js";
import { GENESIS_HASH, hashEvent } from "../src/domain/hash.js";
import {
  exposureFor,
  replayEvents,
  type LedgerState,
} from "../src/domain/replay.js";
import type { LedgerEvent, UnhashedLedgerEvent } from "../src/domain/schema.js";

const at = "2026-12-03T10:00:00.000Z";

function chain(events: UnhashedLedgerEvent[]): LedgerEvent[] {
  const result: LedgerEvent[] = [];
  let previousHash = GENESIS_HASH;
  for (const event of events) {
    const hashed = hashEvent(event, previousHash);
    result.push(hashed);
    previousHash = hashed.hash;
  }
  return result;
}

function initialized(...extra: UnhashedLedgerEvent[]): LedgerEvent[] {
  return chain([
    {
      schemaVersion: 1,
      sequence: 1,
      eventId: "evt_1",
      type: "ledger_initialized",
      recordedAt: at,
      payload: { ledgerId: "ledger_1", currency: "USD" },
    },
    ...extra,
  ]);
}

function reservation(
  sequence: number,
  attemptId: string,
  logicalKey: string,
  estimatedCostMicros: number,
): UnhashedLedgerEvent {
  return {
    schemaVersion: 1,
    sequence,
    eventId: `evt_${sequence}`,
    type: "call_reserved",
    recordedAt: at,
    payload: {
      attemptId,
      attemptNumber: 1,
      logicalKey,
      runId: "run_1",
      estimatedCostMicros,
      reservedAt: at,
      expiresAt: "2026-12-03T10:05:00.000Z",
      policyRevision: 1,
      provider: {
        providerId: "simulated",
        accountScope: "tenant-a",
        lookupKey: attemptId,
      },
    },
  };
}

describe("event hashing", () => {
  it("produces the documented deterministic SHA-256 digest", () => {
    const event = initialized()[0];
    expect(event?.hash).toBe(
      "165fb4659cf631b153475b553631ec2b08990a35a179ff58d47aeef2c57eb014",
    );
    expect(event?.previousHash).toBe(GENESIS_HASH);
  });
});

describe("replayEvents", () => {
  it("rejects a sequence gap at the physical line that contains it", () => {
    const events = initialized({
      schemaVersion: 1,
      sequence: 3,
      eventId: "evt_3",
      type: "policy_configured",
      recordedAt: at,
      payload: {
        revision: 1,
        runCapMicros: 100,
        dayCapMicros: 100,
        reservationTtlMs: 60_000,
      },
    });

    expect(() => replayEvents(events)).toThrowError(
      expect.objectContaining<Partial<LedgerError>>({
        code: "INTEGRITY_ERROR",
        context: expect.objectContaining({ line: 2 }),
      }),
    );
  });

  it("rejects a payload edit whose stored hash was not recomputed", () => {
    const events = initialized();
    const edited = structuredClone(events);
    const first = edited[0];
    if (first?.type === "ledger_initialized") {
      first.payload.currency = "EUR";
    }

    expect(() => replayEvents(edited)).toThrowError(
      expect.objectContaining<Partial<LedgerError>>({
        code: "INTEGRITY_ERROR",
        context: expect.objectContaining({ line: 1 }),
      }),
    );
  });

  it("blocks key reuse after a charged resolution", () => {
    const state = replayEvents(
      initialized(
        reservation(2, "att_1", "logical-1", 250),
        {
          schemaVersion: 1,
          sequence: 3,
          eventId: "evt_3",
          type: "call_dispatched",
          recordedAt: at,
          payload: { attemptId: "att_1", ownerPid: 123 },
        },
        {
          schemaVersion: 1,
          sequence: 4,
          eventId: "evt_4",
          type: "evidence_recorded",
          recordedAt: at,
          payload: {
            evidenceId: "ev_1",
            attemptId: "att_1",
            kind: "late_response",
            provider: {
              providerId: "simulated",
              accountScope: "tenant-a",
              lookupKey: "att_1",
            },
            measuredCostMicros: 175,
            verdict: "measured",
            reference: "late result",
            digest: "a".repeat(64),
            recordedBy: "executor",
          },
        },
        {
          schemaVersion: 1,
          sequence: 5,
          eventId: "evt_5",
          type: "call_resolved",
          recordedAt: at,
          payload: {
            attemptId: "att_1",
            decision: {
              outcome: "settled_measured",
              decidedBy: "late_response",
              actor: "executor",
              rationale: "Provider usage arrived",
              evidenceIds: ["ev_1"],
              costMicros: 175,
            },
          },
        },
      ),
    );

    expect(state.logicalKeys.get("logical-1")?.reservationPermission).toBe(
      "blocked_charged",
    );
    expect(state.attempts.get("att_1")?.effectiveCostMicros).toBe(175n);
  });

  it.each([
    ["not_sent", "call_resolved"],
    ["expired", "reservation_expired"],
  ] as const)("allows safe key reuse after %s", (_name, finalType) => {
    const finalEvent: UnhashedLedgerEvent =
      finalType === "reservation_expired"
        ? {
            schemaVersion: 1,
            sequence: 3,
            eventId: "evt_3",
            type: "reservation_expired",
            recordedAt: at,
            payload: { attemptId: "att_1" },
          }
        : {
            schemaVersion: 1,
            sequence: 3,
            eventId: "evt_3",
            type: "call_resolved",
            recordedAt: at,
            payload: {
              attemptId: "att_1",
              decision: {
                outcome: "not_sent",
                decidedBy: "operator",
                actor: "operator:alice",
                rationale: "Transport log proves no socket opened",
                evidenceIds: ["ev_1"],
                costMicros: 0,
              },
            },
          };
    const evidence: UnhashedLedgerEvent = {
      schemaVersion: 1,
      sequence: 3,
      eventId: "evt_3",
      type: "evidence_recorded",
      recordedAt: at,
      payload: {
        evidenceId: "ev_1",
        attemptId: "att_1",
        kind: "operator_attestation",
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "att_1",
        },
        reference: "transport-log:1",
        digest: "b".repeat(64),
        recordedBy: "operator:alice",
      },
    };
    const baseReservation = reservation(2, "att_1", "logical-safe", 250);
    const events =
      finalType === "reservation_expired"
        ? initialized(baseReservation, finalEvent)
        : initialized(baseReservation, evidence, {
            ...finalEvent,
            sequence: 4,
            eventId: "evt_4",
          });

    const state = replayEvents(events);
    expect(state.logicalKeys.get("logical-safe")?.reservationPermission).toBe(
      "allowed_safe",
    );
  });

  it("adds exposure exactly beyond Number.MAX_SAFE_INTEGER", () => {
    const state: LedgerState = replayEvents(
      initialized(
        reservation(2, "att_1", "logical-1", Number.MAX_SAFE_INTEGER),
        reservation(3, "att_2", "logical-2", Number.MAX_SAFE_INTEGER),
      ),
    );

    expect(exposureFor(state, { runId: "run_1" })).toBe(
      18_014_398_509_481_982n,
    );
  });

  it("rejects dispatch after resolution as an invalid transition", () => {
    const events = initialized(
      reservation(2, "att_1", "logical-1", 10),
      {
        schemaVersion: 1,
        sequence: 3,
        eventId: "evt_3",
        type: "reservation_expired",
        recordedAt: at,
        payload: { attemptId: "att_1" },
      },
      {
        schemaVersion: 1,
        sequence: 4,
        eventId: "evt_4",
        type: "call_dispatched",
        recordedAt: at,
        payload: { attemptId: "att_1", ownerPid: 123 },
      },
    );

    expect(() => replayEvents(events)).toThrowError(
      expect.objectContaining<Partial<LedgerError>>({
        code: "INVALID_TRANSITION",
        context: expect.objectContaining({ line: 4 }),
      }),
    );
  });
});
