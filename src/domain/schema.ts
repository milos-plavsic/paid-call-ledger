import { z } from "zod";

const identifierSchema = z.string().min(1).max(256);
export const timestampSchema = z.iso.datetime({ offset: true });
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);

export const moneyMicrosSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const providerIdentitySchema = z
  .object({
    providerId: identifierSchema,
    accountScope: identifierSchema,
    lookupKey: identifierSchema,
  })
  .strict();

export type ProviderIdentity = z.infer<typeof providerIdentitySchema>;

const timeZoneSchema = z
  .string()
  .min(1)
  .refine((timeZone) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
      return true;
    } catch {
      return false;
    }
  });

export const policySchema = z
  .object({
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    runCapMicros: moneyMicrosSchema,
    dayCapMicros: moneyMicrosSchema,
    reservationTtlMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    dayCapTimezone: timeZoneSchema.optional(),
  })
  .strict();

export type Policy = z.infer<typeof policySchema>;

export const callReservedPayloadSchema = z
  .object({
    attemptId: identifierSchema,
    attemptNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    logicalKey: identifierSchema,
    runId: identifierSchema,
    estimatedCostMicros: moneyMicrosSchema,
    reservedAt: timestampSchema,
    expiresAt: timestampSchema,
    policyRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    provider: providerIdentitySchema,
  })
  .strict();

export const resolutionDecisionSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("settled_measured"),
      decidedBy: z.enum([
        "provider_response",
        "late_response",
        "provider_lookup",
        "operator",
      ]),
      actor: identifierSchema,
      rationale: z.string().min(1).max(2_000),
      evidenceIds: z.array(identifierSchema).min(1),
      costMicros: moneyMicrosSchema,
    })
    .strict(),
  z
    .object({
      outcome: z.literal("settled_assumed"),
      decidedBy: z.literal("operator"),
      actor: identifierSchema,
      rationale: z.string().min(1).max(2_000),
      evidenceIds: z.array(identifierSchema).min(1),
      costMicros: moneyMicrosSchema,
    })
    .strict(),
  z
    .object({
      outcome: z.literal("not_sent"),
      decidedBy: z.enum([
        "provider_response",
        "late_response",
        "provider_lookup",
        "operator",
      ]),
      actor: identifierSchema,
      rationale: z.string().min(1).max(2_000),
      evidenceIds: z.array(identifierSchema).min(1),
      costMicros: z.literal(0).optional(),
    })
    .strict(),
]);

export type ResolutionDecision = z.infer<typeof resolutionDecisionSchema>;

const basePayloads = {
  ledger_initialized: z
    .object({
      ledgerId: identifierSchema,
      currency: z.string().regex(/^[A-Z]{3}$/u),
    })
    .strict(),
  policy_configured: policySchema,
  call_reserved: callReservedPayloadSchema,
  call_dispatched: z
    .object({
      attemptId: identifierSchema,
      ownerPid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  call_inconclusive: z
    .object({
      attemptId: identifierSchema,
      reason: z.enum([
        "timeout",
        "transport_error",
        "process_handover",
        "unknown",
      ]),
    })
    .strict(),
  evidence_recorded: z
    .object({
      evidenceId: identifierSchema,
      attemptId: identifierSchema.optional(),
      kind: z.enum([
        "provider_response",
        "late_response",
        "provider_lookup",
        "aggregate_usage",
        "operator_attestation",
        "transport_log",
      ]),
      provider: providerIdentitySchema.optional(),
      windowStart: timestampSchema.optional(),
      windowEnd: timestampSchema.optional(),
      measuredCostMicros: moneyMicrosSchema.optional(),
      verdict: z
        .enum(["measured", "not_sent", "pending", "unknown"])
        .optional(),
      reference: z.string().min(1).max(2_000),
      digest: hashSchema,
      recordedBy: identifierSchema,
    })
    .strict()
    .superRefine((value, context) => {
      const providerResult =
        value.kind === "provider_response" ||
        value.kind === "late_response" ||
        value.kind === "provider_lookup";
      if (providerResult && value.verdict === undefined) {
        context.addIssue({
          code: "custom",
          path: ["verdict"],
          message: "Provider evidence requires its validated verdict",
        });
      }
      if (!providerResult && value.verdict !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["verdict"],
          message: "Only provider result evidence may carry a verdict",
        });
      }
      if (
        providerResult &&
        value.verdict === "measured" &&
        value.measuredCostMicros === undefined
      ) {
        context.addIssue({
          code: "custom",
          path: ["measuredCostMicros"],
          message: "Measured provider evidence requires measured cost",
        });
      }
      if (
        providerResult &&
        value.verdict !== "measured" &&
        value.measuredCostMicros !== undefined
      ) {
        context.addIssue({
          code: "custom",
          path: ["measuredCostMicros"],
          message: "Non-measured provider evidence cannot carry measured cost",
        });
      }
    }),
  call_resolved: z
    .object({
      attemptId: identifierSchema,
      decision: resolutionDecisionSchema,
    })
    .strict(),
  retry_authorized: z
    .object({
      attemptId: identifierSchema,
      actor: identifierSchema,
      rationale: z.string().min(1).max(2_000),
      evidenceIds: z.array(identifierSchema).min(1),
      acceptPossibleDoubleCharge: z.literal(true),
    })
    .strict(),
  reservation_expired: z.object({ attemptId: identifierSchema }).strict(),
  storage_recovered: z
    .object({
      discardedBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      discardedDigest: hashSchema,
      quarantineFile: identifierSchema,
    })
    .strict(),
} as const;

type EventType = keyof typeof basePayloads;

function eventVariant<T extends EventType>(type: T) {
  return z
    .object({
      schemaVersion: z.literal(1),
      sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      eventId: identifierSchema,
      type: z.literal(type),
      recordedAt: timestampSchema,
      payload: basePayloads[type],
    })
    .strict();
}

export const unhashedLedgerEventSchema = z.discriminatedUnion("type", [
  eventVariant("ledger_initialized"),
  eventVariant("policy_configured"),
  eventVariant("call_reserved"),
  eventVariant("call_dispatched"),
  eventVariant("call_inconclusive"),
  eventVariant("evidence_recorded"),
  eventVariant("call_resolved"),
  eventVariant("retry_authorized"),
  eventVariant("reservation_expired"),
  eventVariant("storage_recovered"),
]);

export type UnhashedLedgerEvent = z.infer<typeof unhashedLedgerEventSchema>;

const ledgerEventVariants = Object.keys(basePayloads).map((type) =>
  eventVariant(type as EventType).extend({
    previousHash: hashSchema,
    hash: hashSchema,
  }),
);

export type LedgerEvent = UnhashedLedgerEvent & {
  previousHash: string;
  hash: string;
};

export const ledgerEventSchema = z.discriminatedUnion(
  "type",
  ledgerEventVariants as [
    (typeof ledgerEventVariants)[number],
    (typeof ledgerEventVariants)[number],
    ...(typeof ledgerEventVariants)[number][],
  ],
) as unknown as z.ZodType<LedgerEvent>;
