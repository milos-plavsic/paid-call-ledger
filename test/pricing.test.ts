import { describe, expect, it } from "vitest";

import { LedgerError } from "../src/domain/errors.js";
import { ModelPricingTable } from "../src/pricing.js";

const baseEntry = {
  providerId: "openai",
  model: "model-x",
  revision: "r1",
  currency: "USD",
  rates: {
    uncachedInput: [{ microsPerMillionTokens: 1_000_000 }],
    output: [{ microsPerMillionTokens: 2_000_000 }],
  },
};

describe("ModelPricingTable", () => {
  it("prices uncached input and output with integer ceiling arithmetic", () => {
    const table = new ModelPricingTable([baseEntry]);
    expect(
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: { uncachedInputTokens: 3, outputTokens: 2 },
      }),
    ).toEqual({ currency: "USD", costMicros: 7 });
  });

  it("rounds the combined call cost once rather than each usage category", () => {
    const table = new ModelPricingTable([
      {
        ...baseEntry,
        rates: {
          uncachedInput: [{ microsPerMillionTokens: 1 }],
          output: [{ microsPerMillionTokens: 1 }],
        },
      },
    ]);
    expect(
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: { uncachedInputTokens: 1, outputTokens: 1 },
      }),
    ).toEqual({ currency: "USD", costMicros: 1 });
  });

  it("prices multiple cache-write classes and cache reads", () => {
    const table = new ModelPricingTable([
      {
        ...baseEntry,
        rates: {
          ...baseEntry.rates,
          cacheRead: [{ microsPerMillionTokens: 100_000 }],
          cacheWrite: {
            short: [{ microsPerMillionTokens: 500_000 }],
            long: [{ microsPerMillionTokens: 1_000_000 }],
          },
        },
      },
    ]);
    expect(
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: {
          uncachedInputTokens: 1_000_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          cacheWriteTokens: { short: 1_000_000, long: 2_000_000 },
        },
      }),
    ).toEqual({ currency: "USD", costMicros: 5_600_000 });
  });

  it("selects rates by context length", () => {
    const table = new ModelPricingTable([
      {
        ...baseEntry,
        rates: {
          uncachedInput: [
            { upToContextTokens: 128_000, microsPerMillionTokens: 1_000_000 },
            { microsPerMillionTokens: 2_000_000 },
          ],
          output: [{ microsPerMillionTokens: 1_000_000 }],
        },
      },
    ]);
    expect(
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: {
          uncachedInputTokens: 1_000_000,
          outputTokens: 0,
          contextLengthTokens: 128_000,
        },
      }).costMicros,
    ).toBe(1_000_000);
    expect(
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: {
          uncachedInputTokens: 1_000_000,
          outputTokens: 0,
          contextLengthTokens: 128_001,
        },
      }).costMicros,
    ).toBe(2_000_000);
  });

  it("requires context length for tiered rates", () => {
    const table = new ModelPricingTable([
      {
        ...baseEntry,
        rates: {
          ...baseEntry.rates,
          uncachedInput: [
            { upToContextTokens: 128_000, microsPerMillionTokens: 1 },
            { microsPerMillionTokens: 2 },
          ],
        },
      },
    ]);
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: { uncachedInputTokens: 1, outputTokens: 1 },
      }),
    ).toThrowError(LedgerError);
  });

  it("rejects usage types without a configured rate", () => {
    const table = new ModelPricingTable([baseEntry]);
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: {
          uncachedInputTokens: 1,
          outputTokens: 1,
          cacheWriteTokens: { unknown: 1 },
        },
      }),
    ).toThrowError(LedgerError);
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: {
          uncachedInputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 1,
        },
      }),
    ).toThrowError(LedgerError);
  });

  it("rejects unknown provider usage fields", () => {
    const table = new ModelPricingTable([baseEntry]);
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: {
          uncachedInputTokens: 1,
          outputTokens: 1,
          surpriseTokens: 100,
        } as never,
      }),
    ).toThrowError(LedgerError);
  });

  it("rejects missing usage instead of treating it as free", () => {
    const table = new ModelPricingTable([baseEntry]);
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "r1",
        usage: undefined as never,
      }),
    ).toThrowError(LedgerError);
  });

  it("refuses unknown pricing revisions", () => {
    const table = new ModelPricingTable([baseEntry]);
    expect(() =>
      table.calculate({
        providerId: "openai",
        model: "model-x",
        revision: "missing",
        usage: { uncachedInputTokens: 1, outputTokens: 1 },
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: "unknown pricing revision",
      }),
    );
  });
});
