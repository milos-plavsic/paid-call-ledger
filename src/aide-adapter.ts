import { createHash } from "node:crypto";

import { LedgerError } from "./domain/errors.js";
import {
  executePaidCall,
  type ExecutePaidCallInput,
  type PaidCallResult,
} from "./executor.js";
import { ModelPricingTable } from "./pricing.js";
import type { ProviderAdapter, ProviderCallResult } from "./reconciler.js";
import type { PaidCallLedger } from "./ledger.js";

export interface AideModelUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface AideModelResponse<Response = unknown> {
  readonly response?: Response;
  readonly text?: string;
  readonly model: string;
  readonly usage?: AideModelUsage;
  readonly reference?: string;
}

export interface AideModelProvider<Request = unknown, Response = unknown> {
  generateText(input: Request): Promise<AideModelResponse<Response>>;
}

export interface ExecuteAideModelCallInput<Request, Response> extends Omit<
  ExecutePaidCallInput<Request, AideModelResponse<Response>>,
  "adapter"
> {
  readonly modelProvider: AideModelProvider<Request, Response>;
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

export function createAideProviderAdapter<Request, Response>(input: {
  readonly provider: AideModelProvider<Request, Response>;
  readonly pricing: ModelPricingTable;
  readonly pricingRevision: string;
  readonly providerId: string;
  readonly accountScope: string;
  readonly currency: string;
  readonly lookupKeyFor?: (descriptor: {
    readonly logicalKey: string;
    readonly attemptToken: string;
  }) => string;
}): ProviderAdapter<Request, AideModelResponse<Response>> {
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
      const settled: ProviderCallResult<AideModelResponse<Response>> = {
        kind: "success",
        response: result,
        costMicros: cost.costMicros,
        reference: `aide:model:${input.providerId}:${result.model}:pricing:${input.pricingRevision}:provider:${digest(result.reference ?? "")}:result:${digest(result)}`,
      };
      return settled;
    },
  };
}

export async function executeAideModelCall<Request, Response>(
  input: ExecuteAideModelCallInput<Request, Response>,
): Promise<PaidCallResult<AideModelResponse<Response>>> {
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
  const adapter = createAideProviderAdapter({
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

export type AideLedger = Pick<PaidCallLedger, "reserve" | "store">;
