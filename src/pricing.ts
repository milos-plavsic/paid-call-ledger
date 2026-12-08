import { z } from "zod";

import { LedgerError } from "./domain/errors.js";

const identifier = z.string().min(1).max(256);
const nonNegativeSafeInt = z.number().int().nonnegative().safe();

const rateSchema = z
  .object({
    microsPerMillionTokens: nonNegativeSafeInt,
    upToContextTokens: nonNegativeSafeInt.optional(),
  })
  .strict();

const rateScheduleSchema = z
  .array(rateSchema)
  .min(1)
  .superRefine((rates, context) => {
    if (
      rates.length === 1 &&
      rates[0]?.upToContextTokens === undefined
    ) {
      return;
    }
    let previous = -1;
    for (const [index, rate] of rates.entries()) {
      if (index === rates.length - 1) {
        if (rate.upToContextTokens !== undefined) {
          context.addIssue({
            code: "custom",
            path: [index, "upToContextTokens"],
            message: "The final context-length rate must be unbounded",
          });
        }
      } else if (
        rate.upToContextTokens === undefined ||
        rate.upToContextTokens <= previous
      ) {
        context.addIssue({
          code: "custom",
          path: [index, "upToContextTokens"],
          message: "Context-length limits must be strictly increasing",
        });
      } else {
        previous = rate.upToContextTokens;
      }
    }
  });

const pricingEntrySchema = z
  .object({
    providerId: identifier,
    model: identifier,
    revision: identifier,
    currency: z.string().regex(/^[A-Z]{3}$/u),
    rates: z
      .object({
        uncachedInput: rateScheduleSchema,
        output: rateScheduleSchema,
        cacheRead: rateScheduleSchema.optional(),
        cacheWrite: z.record(identifier, rateScheduleSchema).optional(),
      })
      .strict(),
  })
  .strict();

const usageSchema = z
  .object({
    uncachedInputTokens: nonNegativeSafeInt,
    outputTokens: nonNegativeSafeInt,
    cacheReadTokens: nonNegativeSafeInt.optional(),
    cacheWriteTokens: z.record(identifier, nonNegativeSafeInt).optional(),
    contextLengthTokens: nonNegativeSafeInt.optional(),
  })
  .strict();

export type UsageRate = z.infer<typeof rateSchema>;
export type PricingEntry = z.infer<typeof pricingEntrySchema>;
export type TokenUsage = z.infer<typeof usageSchema>;

export interface CalculateCostInput {
  readonly providerId: string;
  readonly model: string;
  readonly revision: string;
  readonly usage: TokenUsage;
}

function ceilMillionCost(tokens: number, microsPerMillion: number): bigint {
  const numerator = BigInt(tokens) * BigInt(microsPerMillion);
  return (numerator + 999_999n) / 1_000_000n;
}

function rateForContext(
  rates: readonly UsageRate[],
  contextLengthTokens: number | undefined,
  usageType: string,
): UsageRate {
  if (rates.length === 1) return rates[0]!;
  if (contextLengthTokens === undefined) {
    throw new LedgerError(
      "VALIDATION_ERROR",
      `context length is required to price ${usageType}`,
    );
  }
  const rate = rates.find(
    (candidate) =>
      candidate.upToContextTokens === undefined ||
      contextLengthTokens <= candidate.upToContextTokens,
  );
  if (rate === undefined) {
    throw new LedgerError(
      "VALIDATION_ERROR",
      `no context-length rate covers ${usageType}`,
      { contextLengthTokens, usageType },
    );
  }
  return rate;
}

export class ModelPricingTable {
  readonly #entries: ReadonlyMap<string, PricingEntry>;

  public constructor(entries: readonly PricingEntry[]) {
    const parsed = entries.map((entry) => pricingEntrySchema.parse(entry));
    const map = new Map<string, PricingEntry>();
    for (const entry of parsed) {
      const key = `${entry.providerId}\u0000${entry.model}\u0000${entry.revision}`;
      if (map.has(key)) {
        throw new LedgerError(
          "VALIDATION_ERROR",
          "duplicate pricing revision",
        );
      }
      map.set(key, entry);
    }
    this.#entries = map;
  }

  public calculate(input: CalculateCostInput): {
    readonly currency: string;
    readonly costMicros: number;
  } {
    const parsed = usageSchema.safeParse(input.usage);
    if (!parsed.success) {
      throw new LedgerError(
        "VALIDATION_ERROR",
        "provider usage contains missing or unsupported fields",
        { issues: parsed.error.issues },
      );
    }
    const key = `${input.providerId}\u0000${input.model}\u0000${input.revision}`;
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      throw new LedgerError("VALIDATION_ERROR", "unknown pricing revision", {
        providerId: input.providerId,
        model: input.model,
        revision: input.revision,
      });
    }

    const usage = parsed.data;
    const writeUsage = usage.cacheWriteTokens ?? {};
    const writeRates: Readonly<Record<string, readonly UsageRate[]>> =
      entry.rates.cacheWrite ?? {};
    for (const usageType of Object.keys(writeUsage)) {
      if (writeRates[usageType] === undefined) {
        throw new LedgerError(
          "VALIDATION_ERROR",
          "provider reported a cache-write usage type without a configured rate",
          { usageType },
        );
      }
    }
    if (
      usage.cacheReadTokens !== undefined &&
      entry.rates.cacheRead === undefined
    ) {
      throw new LedgerError(
        "VALIDATION_ERROR",
        "provider reported cache reads without a configured rate",
      );
    }

    let total = 0n;
    const add = (
      usageType: string,
      tokens: number,
      rates: readonly UsageRate[],
    ) => {
      const rate = rateForContext(
        rates,
        usage.contextLengthTokens,
        usageType,
      );
      total += ceilMillionCost(tokens, rate.microsPerMillionTokens);
    };

    add("uncached input", usage.uncachedInputTokens, entry.rates.uncachedInput);
    add("output", usage.outputTokens, entry.rates.output);
    if (
      usage.cacheReadTokens !== undefined &&
      entry.rates.cacheRead !== undefined
    ) {
      add("cache read", usage.cacheReadTokens, entry.rates.cacheRead);
    }
    for (const [usageType, tokens] of Object.entries(writeUsage)) {
      add(
        `cache write ${usageType}`,
        tokens,
        writeRates[usageType]!,
      );
    }

    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new LedgerError(
        "VALIDATION_ERROR",
        "priced cost exceeds safe integer range",
      );
    }
    return { currency: entry.currency, costMicros: Number(total) };
  }
}
