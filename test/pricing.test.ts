import { describe, expect, it } from "vitest";

import { LedgerError } from "../src/domain/errors.js";
import { ModelPricingTable } from "../src/pricing.js";

describe("ModelPricingTable", () => {
  const table = new ModelPricingTable([
    {
      providerId: "openai",
      model: "gpt-5.6",
      revision: "2026-12-06",
      currency: "USD",
      inputMicrosPerMillionTokens: 1_000_000,
      outputMicrosPerMillionTokens: 2_000_000,
    },
  ]);

  it("prices validated usage with integer ceiling arithmetic", () => {
    expect(
      table.calculate({
        providerId: "openai",
        model: "gpt-5.6",
        revision: "2026-12-06",
        inputTokens: 3,
        outputTokens: 2,
      }),
    ).toEqual({ currency: "USD", costMicros: 7 });
  });

  it("refuses unknown pricing revisions", () => {
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "gpt-5.6",
        revision: "missing",
        inputTokens: 1,
        outputTokens: 1,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: "unknown pricing revision",
      }),
    );
  });

  it("rejects missing usage instead of treating it as free", () => {
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "gpt-5.6",
        revision: "2026-12-06",
        inputTokens: undefined,
        outputTokens: 1,
      }),
    ).toThrowError(LedgerError);
  });
});
