import { z } from "zod";

import { LedgerError } from "./domain/errors.js";

const identifier = z.string().min(1).max(256);
const nonNegativeSafeInt = z.number().int().nonnegative().safe();

const pricingEntrySchema = z
  .object({
    providerId: identifier,
    model: identifier,
    revision: identifier,
    currency: z.string().regex(/^[A-Z]{3}$/u),
    inputMicrosPerMillionTokens: nonNegativeSafeInt,
    outputMicrosPerMillionTokens: nonNegativeSafeInt,
  })
  .strict();

const usageSchema = z
  .object({
    inputTokens: nonNegativeSafeInt,
    outputTokens: nonNegativeSafeInt,
  })
  .strict();

export type PricingEntry = z.infer<typeof pricingEntrySchema>;
export type TokenUsage = z.infer<typeof usageSchema>;

export interface CalculateCostInput {
  readonly providerId: string;
  readonly model: string;
  readonly revision: string;
  readonly inputTokens: number | undefined;
  readonly outputTokens: number | undefined;
}

function ceilMillionCost(tokens: number, microsPerMillion: number): bigint {
  const numerator = BigInt(tokens) * BigInt(microsPerMillion);
  return (numerator + 999_999n) / 1_000_000n;
}

export class ModelPricingTable {
  readonly #entries: ReadonlyMap<string, PricingEntry>;

  public constructor(entries: readonly PricingEntry[]) {
    const parsed = entries.map((entry) => pricingEntrySchema.parse(entry));
    const map = new Map<string, PricingEntry>();
    for (const entry of parsed) {
      const key = `${entry.providerId}\u0000${entry.model}\u0000${entry.revision}`;
      if (map.has(key)) {
        throw new LedgerError("VALIDATION_ERROR", "duplicate pricing revision");
      }
      map.set(key, entry);
    }
    this.#entries = map;
  }

  public calculate(input: CalculateCostInput): {
    readonly currency: string;
    readonly costMicros: number;
  } {
    const parsed = usageSchema.safeParse({
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
    });
    if (!parsed.success) {
      throw new LedgerError(
        "VALIDATION_ERROR",
        "provider usage is required to calculate paid model cost",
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
    const total =
      ceilMillionCost(
        parsed.data.inputTokens,
        entry.inputMicrosPerMillionTokens,
      ) +
      ceilMillionCost(
        parsed.data.outputTokens,
        entry.outputMicrosPerMillionTokens,
      );
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new LedgerError(
        "VALIDATION_ERROR",
        "priced cost exceeds safe integer range",
      );
    }
    return { currency: entry.currency, costMicros: Number(total) };
  }
}
