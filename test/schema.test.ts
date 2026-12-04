import { describe, expect, it } from "vitest";

import {
  callReservedPayloadSchema,
  moneyMicrosSchema,
  providerIdentitySchema,
  resolutionDecisionSchema,
} from "../src/domain/schema.js";

describe("ledger input schemas", () => {
  it("rejects negative, fractional, and unsafe monetary amounts", () => {
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(moneyMicrosSchema.safeParse(value).success).toBe(false);
    }
    expect(moneyMicrosSchema.parse(0)).toBe(0);
    expect(moneyMicrosSchema.parse(Number.MAX_SAFE_INTEGER)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it("rejects unknown fields at external boundaries", () => {
    expect(
      providerIdentitySchema.safeParse({
        providerId: "openai",
        accountScope: "production",
        lookupKey: "attempt-1",
        credential: "must-not-be-stored",
      }).success,
    ).toBe(false);
  });

  it("requires complete non-secret provider identity on reservations", () => {
    const base = {
      attemptId: "att_1",
      attemptNumber: 1,
      logicalKey: "invoice-summary:42",
      runId: "run_1",
      estimatedCostMicros: 250,
      reservedAt: "2026-12-03T10:00:00.000Z",
      expiresAt: "2026-12-03T10:05:00.000Z",
      policyRevision: 1,
    };

    expect(callReservedPayloadSchema.safeParse(base).success).toBe(false);
    expect(
      callReservedPayloadSchema.safeParse({
        ...base,
        provider: {
          providerId: "simulated",
          accountScope: "tenant-a",
          lookupKey: "att_1",
        },
      }).success,
    ).toBe(true);
  });

  it("enforces evidence and cost requirements for each resolution outcome", () => {
    const common = {
      decidedBy: "operator",
      actor: "operator:alice",
      rationale: "Reviewed billing export and transport logs",
      evidenceIds: ["ev_1"],
    } as const;

    expect(
      resolutionDecisionSchema.safeParse({
        ...common,
        outcome: "settled_measured",
      }).success,
    ).toBe(false);
    expect(
      resolutionDecisionSchema.safeParse({
        ...common,
        outcome: "settled_measured",
        costMicros: 175,
      }).success,
    ).toBe(true);
    expect(
      resolutionDecisionSchema.safeParse({
        ...common,
        outcome: "not_sent",
        costMicros: 1,
      }).success,
    ).toBe(false);
    expect(
      resolutionDecisionSchema.safeParse({
        ...common,
        outcome: "settled_assumed",
        costMicros: 250,
      }).success,
    ).toBe(true);
  });
});
