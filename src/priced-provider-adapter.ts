import { createHash } from "node:crypto";

import { LedgerError } from "./domain/errors.js";
import {
  executePaidCall,
  type ExecutePaidCallInput,
  type PaidCallResult,
} from "./executor.js";
import { ModelPricingTable } from "./pricing.js";
import type { ProviderAdapter, ProviderCallResult } from "./reconciler.js";

export interface PricedProviderUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface PricedProviderResponse<Response = unknown> {
  readonly response?: Response;
  readonly text?: string;
  readonly model: string;
  readonly usage?: PricedProviderUsage;
  readonly reference?: string;
}

export interface PricedModelProvider<Request = unknown, Response = unknown> {
  generateText(input: Request): Promise<PricedProviderResponse<Response>>;
}

export interface ExecutePricedProviderCallInput<Request, Response>
  extends Omit<
    ExecutePaidCallInput<Request, PricedProviderResponse<Response>>,
    "adapter"
  > {
  readonly modelProvider: PricedModelProvider<Request, Response>;
  readonly pricing: ModelPricingTable;
  readonly pricingRevision: string;
  readonly providerId: string;
  readonly accountScope: string;
  readonly currency: string;
  readonly lookupKeyFor?: (input: {
    readonly logicalKey: string;
    readonly attemptToken: string;
  }) => string;
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

export function createPricedProviderAdapter<Request, Response>(input: {
  readonly provider: PricedModelProvider<Request, Response>;
  readonly pricing: ModelPricingTable;
  readonly pricingRevision: string;
  readonly providerId: string;
  readonly accountScope: string;
  readonly currency: string;
  readonly lookupKeyFor?: (descriptor: {
    readonly logicalKey: string;
    readonly attemptToken: string;
  }) => string;
}): ProviderAdapter<Request, PricedProviderResponse<Response>> {
  return {
    providerId: input.providerId,
    accountScope: input.accountScope,
    lookupKeyFor: (descriptor) =>
      input.lookupKeyFor?.(descriptor) ??
      `${descriptor.logicalKey}:${descriptor.attemptToken}`,
    call: async ({ request }) => {
      const result = await input.provider.generateText(request);
      const usage = result.usage;
      if (
        usage?.inputTokens === undefined ||
        usage.outputTokens === undefined
      ) {
        throw new LedgerError(
          "VALIDATION_ERROR",
          "provider response omitted token usage",
        );
      }
      const cost = input.pricing.calculate({
        providerId: input.providerId,
        model: result.model,
        revision: input.pricingRevision,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      });
      if (cost.currency !== input.currency) {
        throw new LedgerError(
          "VALIDATION_ERROR",
          "pricing currency does not match ledger currency",
          {
            pricingCurrency: cost.currency,
            ledgerCurrency: input.currency,
          },
        );
      }
      const settled: ProviderCallResult<PricedProviderResponse<Response>> = {
        kind: "success",
        response: result,
        costMicros: cost.costMicros,
        reference: `model-call:${input.providerId}:${result.model}:pricing:${input.pricingRevision}:provider:${digest(result.reference ?? "")}:result:${digest(result)}`,
      };
      return settled;
    },
  };
}

export async function executePricedProviderCall<Request, Response>(
  input: ExecutePricedProviderCallInput<Request, Response>,
): Promise<PaidCallResult<PricedProviderResponse<Response>>> {
  const {
    modelProvider,
    pricing,
    pricingRevision,
    providerId,
    accountScope,
    currency,
    lookupKeyFor,
    ...execution
  } = input;
  const adapter = createPricedProviderAdapter({
    provider: modelProvider,
    pricing,
    pricingRevision,
    providerId,
    accountScope,
    currency,
    ...(lookupKeyFor === undefined ? {} : { lookupKeyFor }),
  });
  return executePaidCall({
    ...execution,
    adapter,
  });
}

