import { z } from "zod";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import {
  providerIdentitySchema,
  policySchema,
  resolutionDecisionSchema,
  timestampSchema,
} from "../domain/schema.js";
import type {
  AttemptState,
  EvidenceState,
  LedgerState,
  LogicalKeyState,
} from "../domain/replay.js";

const safeInt = z.number().int().nonnegative().safe();
const bigintString = z.string().regex(/^\d+$/u);

const attemptSchema = z
  .object({
    attemptId: z.string().min(1),
    attemptNumber: z.number().int().positive().safe(),
    logicalKey: z.string().min(1),
    runId: z.string().min(1),
    estimatedCostMicros: safeInt,
    reservedAt: timestampSchema,
    expiresAt: timestampSchema,
    policyRevision: z.number().int().positive().safe(),
    provider: providerIdentitySchema,
    status: z.enum([
      "RESERVED",
      "DISPATCHED",
      "INCONCLUSIVE",
      "SETTLED",
      "EXPIRED",
    ]),
    effectiveCostMicros: bigintString,
    decision: resolutionDecisionSchema.optional(),
    retryAuthorized: z.boolean(),
    dispatchedByPid: z.number().int().positive().safe().optional(),
    inconclusiveReason: z
      .enum(["timeout", "transport_error", "process_handover", "unknown"])
      .optional(),
  })
  .strict();

const evidenceSchema = z
  .object({
    evidenceId: z.string().min(1),
    attemptId: z.string().min(1).optional(),
    kind: z.enum([
      "provider_response",
      "late_response",
      "provider_lookup",
      "aggregate_usage",
      "operator_attestation",
      "transport_log",
    ]),
    measuredCostMicros: safeInt.optional(),
    verdict: z.enum(["measured", "not_sent", "pending", "unknown"]).optional(),
    provider: providerIdentitySchema.optional(),
    windowStart: timestampSchema.optional(),
    windowEnd: timestampSchema.optional(),
    reference: z.string().min(1).max(2_000),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    recordedBy: z.string().min(1),
  })
  .strict();

const logicalKeySchema = z.object({
  latestAttemptNumber: z.number().int().positive().safe(),
  reservationPermission: z.enum([
    "allowed_safe",
    "allowed_authorized",
    "blocked_active",
    "blocked_charged",
  ]),
});

const stateSchema = z
  .object({
    ledgerId: z.string().min(1).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .optional(),
    policy: policySchema.optional(),
    attempts: z.array(attemptSchema),
    attemptIdsByLogicalKey: z.array(z.tuple([z.string(), z.array(z.string())])),
    logicalKeys: z.array(z.tuple([z.string(), logicalKeySchema])),
    evidence: z.array(z.tuple([z.string(), evidenceSchema])),
    eventCount: safeInt,
    headHash: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

const snapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    sequence: safeInt,
    headHash: z.string().regex(/^[a-f0-9]{64}$/u),
    stateHash: z.string().regex(/^[a-f0-9]{64}$/u),
    integrityTag: z.string().regex(/^[a-f0-9]{64}$/u),
    state: stateSchema,
  })
  .strict();

export interface LedgerSnapshot {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly headHash: string;
  readonly stateHash: string;
  readonly integrityTag: string;
  readonly state: LedgerState;
}

function hashState(state: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(state), "utf8")
    .digest("hex");
}

function integrityTag(
  snapshot: {
    readonly schemaVersion: 1;
    readonly sequence: number;
    readonly headHash: string;
    readonly stateHash: string;
    readonly state: unknown;
  },
  key: Buffer,
): string {
  return createHmac("sha256", key)
    .update(JSON.stringify(snapshot), "utf8")
    .digest("hex");
}

function snapshotAttempt(attempt: AttemptState) {
  return {
    ...attempt,
    effectiveCostMicros: attempt.effectiveCostMicros.toString(),
  };
}

function snapshotEvidence(evidence: EvidenceState) {
  return { ...evidence };
}

export function serializeSnapshot(state: LedgerState, key: Buffer): string {
  const statePayload = {
    ...(state.ledgerId === undefined ? {} : { ledgerId: state.ledgerId }),
    ...(state.currency === undefined ? {} : { currency: state.currency }),
    ...(state.policy === undefined ? {} : { policy: state.policy }),
    attempts: [...state.attempts.values()].map(snapshotAttempt),
    attemptIdsByLogicalKey: [...state.attemptIdsByLogicalKey.entries()],
    logicalKeys: [...state.logicalKeys.entries()],
    evidence: [...state.evidence.entries()].map(([id, item]) => [
      id,
      snapshotEvidence(item),
    ]),
    eventCount: state.eventCount,
    headHash: state.headHash,
  };
  const unsignedSnapshot = {
    schemaVersion: 1 as const,
    sequence: state.eventCount,
    headHash: state.headHash,
    stateHash: hashState(statePayload),
    state: statePayload,
  };
  const snapshot = {
    ...unsignedSnapshot,
    integrityTag: integrityTag(unsignedSnapshot, key),
  };
  return `${JSON.stringify(snapshot)}\n`;
}

export function parseSnapshot(
  raw: string,
  key: Buffer | undefined,
): LedgerSnapshot | undefined {
  if (key === undefined) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  const parsed = snapshotSchema.safeParse(parsedJson);
  if (!parsed.success) return undefined;
  const { integrityTag: suppliedTag, ...unsignedSnapshot } = parsed.data;
  const expectedTag = integrityTag(unsignedSnapshot, key);
  const supplied = Buffer.from(suppliedTag, "hex");
  const expected = Buffer.from(expectedTag, "hex");
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  ) {
    return undefined;
  }
  if (
    parsed.data.state.eventCount !== parsed.data.sequence ||
    parsed.data.state.headHash !== parsed.data.headHash ||
    hashState(parsed.data.state) !== parsed.data.stateHash
  ) {
    return undefined;
  }
  try {
    const state: LedgerState = {
      ...(parsed.data.state.ledgerId === undefined
        ? {}
        : { ledgerId: parsed.data.state.ledgerId }),
      ...(parsed.data.state.currency === undefined
        ? {}
        : { currency: parsed.data.state.currency }),
      ...(parsed.data.state.policy === undefined
        ? {}
        : { policy: parsed.data.state.policy }),
      attempts: new Map(
        parsed.data.state.attempts.map((attempt) => [
          attempt.attemptId,
          (() => {
            const {
              decision,
              dispatchedByPid,
              inconclusiveReason,
              ...required
            } = attempt;
            return {
              ...required,
              ...(decision === undefined ? {} : { decision }),
              ...(dispatchedByPid === undefined ? {} : { dispatchedByPid }),
              ...(inconclusiveReason === undefined
                ? {}
                : { inconclusiveReason }),
              effectiveCostMicros: BigInt(attempt.effectiveCostMicros),
            };
          })(),
        ]),
      ),
      attemptIdsByLogicalKey: new Map(parsed.data.state.attemptIdsByLogicalKey),
      logicalKeys: new Map<string, LogicalKeyState>(
        parsed.data.state.logicalKeys,
      ),
      evidence: new Map<string, EvidenceState>(
        parsed.data.state.evidence.map(([id, evidence]) => {
          const {
            attemptId,
            measuredCostMicros,
            verdict,
            provider,
            windowStart,
            windowEnd,
            ...required
          } = evidence;
          return [
            id,
            {
              ...required,
              ...(attemptId === undefined ? {} : { attemptId }),
              ...(measuredCostMicros === undefined
                ? {}
                : { measuredCostMicros }),
              ...(verdict === undefined ? {} : { verdict }),
              ...(provider === undefined ? {} : { provider }),
              ...(windowStart === undefined ? {} : { windowStart }),
              ...(windowEnd === undefined ? {} : { windowEnd }),
            },
          ];
        }),
      ),
      eventCount: parsed.data.state.eventCount,
      headHash: parsed.data.state.headHash,
    };
    return {
      schemaVersion: 1,
      sequence: parsed.data.sequence,
      headHash: parsed.data.headHash,
      stateHash: parsed.data.stateHash,
      integrityTag: parsed.data.integrityTag,
      state,
    };
  } catch {
    return undefined;
  }
}
