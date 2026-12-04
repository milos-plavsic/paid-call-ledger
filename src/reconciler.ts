export interface ProviderAttemptDescriptor {
  readonly logicalKey: string;
  readonly attemptToken: string;
}

export type ProviderCallResult<Response> =
  | {
      readonly kind: "success";
      readonly response: Response;
      readonly costMicros: number;
      readonly reference: string;
    }
  | {
      readonly kind: "not_sent";
      readonly reference: string;
      readonly reason: string;
    };

import { z } from "zod";

import { moneyMicrosSchema } from "./domain/schema.js";

export interface ProviderCallInput<Request> {
  readonly request: Request;
  readonly lookupKey: string;
}

export interface ProviderAdapter<Request = unknown, Response = unknown> {
  readonly providerId: string;
  readonly accountScope: string;
  lookupKeyFor(attempt: ProviderAttemptDescriptor): string;
  call(
    input: ProviderCallInput<Request>,
  ): Promise<ProviderCallResult<Response>>;
}

export type LookupResult =
  | {
      readonly kind: "measured";
      readonly costMicros: number;
      readonly reference: string;
    }
  | { readonly kind: "not_sent"; readonly reference: string }
  | { readonly kind: "pending"; readonly reference: string }
  | { readonly kind: "unknown"; readonly reference: string };

export interface LookupInput {
  readonly attemptId: string;
  readonly logicalKey: string;
  readonly lookupKey: string;
}

export interface LookupCapableAdapter<
  Request = unknown,
  Response = unknown,
> extends ProviderAdapter<Request, Response> {
  lookup(input: LookupInput): Promise<LookupResult>;
}

export function hasLookup(
  adapter: ProviderAdapter,
): adapter is LookupCapableAdapter {
  return "lookup" in adapter && typeof adapter.lookup === "function";
}

export class AmbiguousProviderError extends Error {
  public constructor(message = "Provider call outcome is ambiguous") {
    super(message);
    this.name = "AmbiguousProviderError";
  }
}

export const providerCallResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("success"),
      response: z.unknown(),
      costMicros: moneyMicrosSchema,
      reference: z.string().min(1).max(2_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("not_sent"),
      reference: z.string().min(1).max(2_000),
      reason: z.string().min(1).max(2_000),
    })
    .strict(),
]);

export const lookupResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("measured"),
      costMicros: moneyMicrosSchema,
      reference: z.string().min(1).max(2_000),
    })
    .strict(),
  ...(["not_sent", "pending", "unknown"] as const).map((kind) =>
    z
      .object({
        kind: z.literal(kind),
        reference: z.string().min(1).max(2_000),
      })
      .strict(),
  ),
]);
