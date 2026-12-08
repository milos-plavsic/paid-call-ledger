import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import { LedgerError } from "./domain/errors.js";
import type { AttemptState, LedgerState } from "./domain/replay.js";
import {
  moneyMicrosSchema,
  providerIdentitySchema,
  resolutionDecisionSchema,
  timestampSchema,
  type Policy,
  type ProviderIdentity,
  type ResolutionDecision,
  type UnhashedLedgerEvent,
} from "./domain/schema.js";
import type { LedgerStore, VerificationResult } from "./store/types.js";
import {
  hasLookup,
  lookupResultSchema,
  type ProviderAdapter,
} from "./reconciler.js";

const identifierSchema = z.string().min(1).max(256);
const currencySchema = z.string().regex(/^[A-Z]{3}$/u);
const MAX_DATE_MS = 8_640_000_000_000_000;
const policyInputSchema = z
  .object({
    runCapMicros: moneyMicrosSchema,
    dayCapMicros: moneyMicrosSchema,
    reservationTtlMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    dayCapTimezone: z
      .string()
      .min(1)
      .refine((timeZone) => {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone });
          return true;
        } catch {
          return false;
        }
      })
      .optional(),
  })
  .strict();
const policySelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("latest") }).strict(),
  z
    .object({
      mode: z.literal("exact"),
      revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
]);
const reserveInputSchema = z
  .object({
    logicalKey: identifierSchema,
    runId: identifierSchema,
    estimatedCostMicros: moneyMicrosSchema,
    provider: providerIdentitySchema,
    policy: policySelectionSchema,
  })
  .strict();

export type PolicySelection = z.infer<typeof policySelectionSchema>;
export type ReserveInput = z.infer<typeof reserveInputSchema>;

function reservationDeadline(nowMs: number, ttlMs: number): string {
  const deadlineMs = nowMs + ttlMs;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs > MAX_DATE_MS) {
    throw new LedgerError(
      "VALIDATION_ERROR",
      "reservationTtlMs produces an unrepresentable expiry deadline",
    );
  }
  const deadline = new Date(deadlineMs).toISOString();
  if (!timestampSchema.safeParse(deadline).success) {
    throw new LedgerError(
      "VALIDATION_ERROR",
      "reservationTtlMs produces an expiry outside the event timestamp format",
    );
  }
  return deadline;
}

const evidenceInputSchema = z
  .object({
    evidenceId: identifierSchema.optional(),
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
    windowStart: z.iso.datetime({ offset: true }).optional(),
    windowEnd: z.iso.datetime({ offset: true }).optional(),
    measuredCostMicros: moneyMicrosSchema.optional(),
    verdict: z.enum(["measured", "not_sent", "pending", "unknown"]).optional(),
    reference: z.string().min(1).max(2_000),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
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
  });

export type EvidenceInput = z.input<typeof evidenceInputSchema>;

export interface PaidCallLedgerOptions {
  readonly store: LedgerStore;
  readonly clock?: () => Date;
  readonly idFactory?: (prefix: string) => string;
}

export interface LedgerStatus extends LedgerState {
  readonly currentDay: string;
  readonly currentDayTimezone: string;
  readonly currentDayExposureMicros: bigint;
  readonly runExposureMicros: ReadonlyMap<string, bigint>;
  readonly expiryEligibleAttemptIds: readonly string[];
  readonly overCap: boolean;
}

export interface JsonLedgerStatus {
  readonly ledgerId?: string;
  readonly currency?: string;
  readonly policy?: Policy;
  readonly eventCount: number;
  readonly headHash: string;
  readonly currentDay: string;
  readonly currentDayTimezone: string;
  readonly currentDayExposureMicros: string;
  readonly runExposureMicros: Readonly<Record<string, string>>;
  readonly expiryEligibleAttemptIds: readonly string[];
  readonly overCap: boolean;
  readonly attempts: readonly {
    readonly attemptId: string;
    readonly logicalKey: string;
    readonly runId: string;
    readonly status: AttemptState["status"];
    readonly effectiveCostMicros: string;
  }[];
}

function assertInitialized(state: LedgerState): void {
  if (state.ledgerId === undefined) {
    throw new LedgerError(
      "INVALID_TRANSITION",
      "The ledger is not initialized",
    );
  }
}

function currentPolicy(state: LedgerState): Policy {
  assertInitialized(state);
  if (state.policy === undefined) {
    throw new LedgerError("INVALID_TRANSITION", "No cap policy is configured");
  }
  return state.policy;
}

function isExpiryDue(attempt: AttemptState, nowMs: number): boolean {
  return (
    attempt.status === "RESERVED" && Date.parse(attempt.expiresAt) <= nowMs
  );
}

function isLocalProcessAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return undefined;
  }
}

function sameProviderIdentity(
  left: ProviderIdentity,
  right: ProviderIdentity,
): boolean {
  return (
    left.providerId === right.providerId &&
    left.accountScope === right.accountScope &&
    left.lookupKey === right.lookupKey
  );
}

function internalActor(
  prefix: "adapter" | "reconciler",
  value: string,
): string {
  const actor = `${prefix}:${value}`;
  return actor.length <= 256
    ? actor
    : `${prefix}:sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function assertProviderIdentityUnused(
  state: LedgerState,
  provider: ProviderIdentity,
): void {
  const existing = [...state.attempts.values()].find((attempt) =>
    sameProviderIdentity(attempt.provider, provider),
  );
  if (existing !== undefined) {
    throw new LedgerError(
      "IDEMPOTENCY_CONFLICT",
      "The provider lookup identity is already assigned to another attempt",
      { attemptId: existing.attemptId },
    );
  }
}

function calendarDay(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function effectiveExposure(
  state: LedgerState,
  filter: {
    readonly runId?: string;
    readonly day?: string;
    readonly timeZone?: string;
  },
  nowMs: number,
): bigint {
  let total = 0n;
  for (const attempt of state.attempts.values()) {
    if (isExpiryDue(attempt, nowMs)) continue;
    if (filter.runId !== undefined && attempt.runId !== filter.runId) continue;
    if (
      filter.day !== undefined &&
      calendarDay(new Date(attempt.reservedAt), filter.timeZone ?? "UTC") !==
        filter.day
    ) {
      continue;
    }
    total += attempt.effectiveCostMicros;
  }
  return total;
}

export class PaidCallLedger {
  public readonly store: LedgerStore;
  readonly #clock: () => Date;
  readonly #idFactory: (prefix: string) => string;

  public constructor(options: PaidCallLedgerOptions) {
    this.store = options.store;
    this.#clock = options.clock ?? (() => new Date());
    this.#idFactory =
      options.idFactory ?? ((prefix) => `${prefix}_${randomUUID()}`);
  }

  public async initialize(input: {
    readonly ledgerId: string;
    readonly currency: string;
  }): Promise<void> {
    const parsed = z
      .object({ ledgerId: identifierSchema, currency: currencySchema })
      .strict()
      .parse(input);
    await this.store.transact(async (transaction) => {
      if (transaction.state.ledgerId !== undefined) {
        if (
          transaction.state.ledgerId === parsed.ledgerId &&
          transaction.state.currency === parsed.currency
        ) {
          return;
        }
        throw new LedgerError(
          "INVALID_TRANSITION",
          "The ledger is already initialized with different identity",
        );
      }
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory("evt"),
          type: "ledger_initialized",
          recordedAt: this.#clock().toISOString(),
          payload: parsed,
        },
      ]);
    });
  }

  public async configurePolicy(
    input: z.input<typeof policyInputSchema>,
  ): Promise<Policy> {
    const parsed = policyInputSchema.parse(input);
    return this.store.transact(async (transaction) => {
      assertInitialized(transaction.state);
      const now = this.#clock();
      reservationDeadline(now.getTime(), parsed.reservationTtlMs);
      const policy: Policy = {
        revision: (transaction.state.policy?.revision ?? 0) + 1,
        ...parsed,
        dayCapTimezone: parsed.dayCapTimezone ?? "UTC",
      };
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory("evt"),
          type: "policy_configured",
          recordedAt: now.toISOString(),
          payload: policy,
        },
      ]);
      return policy;
    });
  }

  #expiryEvents(state: LedgerState, now: Date): UnhashedLedgerEvent[] {
    const events: UnhashedLedgerEvent[] = [];
    for (const attempt of state.attempts.values()) {
      if (!isExpiryDue(attempt, now.getTime())) continue;
      events.push({
        schemaVersion: 1,
        sequence: state.eventCount + events.length + 1,
        eventId: this.#idFactory("evt"),
        type: "reservation_expired",
        recordedAt: now.toISOString(),
        payload: { attemptId: attempt.attemptId },
      });
    }
    return events;
  }

  public async reserve(input: ReserveInput): Promise<AttemptState> {
    const parsed = reserveInputSchema.parse(input);
    return this.store.transact(async (transaction) => {
      const now = this.#clock();
      const expiryEvents = this.#expiryEvents(transaction.state, now);
      if (expiryEvents.length > 0) {
        await transaction.append(expiryEvents);
      }

      const state = transaction.state;
      const policy = currentPolicy(state);
      assertProviderIdentityUnused(state, parsed.provider);
      if (
        parsed.policy.mode === "exact" &&
        parsed.policy.revision !== policy.revision
      ) {
        throw new LedgerError(
          "POLICY_REVISION_MISMATCH",
          "The requested cap-policy revision is no longer current",
          {
            requestedRevision: parsed.policy.revision,
            currentRevision: policy.revision,
          },
        );
      }

      const key = state.logicalKeys.get(parsed.logicalKey);
      const activeAttempt = [...state.attempts.values()]
        .filter((attempt) => attempt.logicalKey === parsed.logicalKey)
        .sort((left, right) => right.attemptNumber - left.attemptNumber)[0];
      const activeIsDue =
        activeAttempt !== undefined &&
        isExpiryDue(activeAttempt, now.getTime());
      const activeDueReleasesKey =
        activeIsDue &&
        ![...state.attempts.values()].some(
          (candidate) =>
            candidate.logicalKey === parsed.logicalKey &&
            candidate.attemptId !== activeAttempt.attemptId &&
            ((candidate.status === "RESERVED" &&
              !isExpiryDue(candidate, now.getTime())) ||
              candidate.status === "DISPATCHED" ||
              candidate.status === "INCONCLUSIVE" ||
              (candidate.status === "SETTLED" &&
                candidate.decision?.outcome !== "not_sent")),
        );
      if (
        key !== undefined &&
        key.reservationPermission !== "allowed_safe" &&
        key.reservationPermission !== "allowed_authorized" &&
        !activeDueReleasesKey
      ) {
        throw new LedgerError(
          "IDEMPOTENCY_CONFLICT",
          "The logical call already has an attempt and is not safe to dispatch again",
          {
            logicalKey: parsed.logicalKey,
            ...(activeAttempt === undefined
              ? {}
              : { attemptId: activeAttempt.attemptId }),
          },
        );
      }

      const nowMs = now.getTime();
      const dayCapTimezone = policy.dayCapTimezone ?? "UTC";
      const day = calendarDay(now, dayCapTimezone);
      const estimate = BigInt(parsed.estimatedCostMicros);
      const runExposure = effectiveExposure(
        state,
        { runId: parsed.runId },
        nowMs,
      );
      if (runExposure + estimate > BigInt(policy.runCapMicros)) {
        throw new LedgerError(
          "CAP_EXCEEDED",
          "The per-run cap would be exceeded",
          {
            dimension: "run",
            capMicros: policy.runCapMicros,
            exposureMicros: runExposure.toString(),
            estimateMicros: parsed.estimatedCostMicros,
          },
        );
      }
      const dayExposure = effectiveExposure(
        state,
        { day, timeZone: dayCapTimezone },
        nowMs,
      );
      if (dayExposure + estimate > BigInt(policy.dayCapMicros)) {
        throw new LedgerError(
          "CAP_EXCEEDED",
          "The configured day cap would be exceeded",
          {
            dimension: "day",
            day,
            timeZone: dayCapTimezone,
            capMicros: policy.dayCapMicros,
            exposureMicros: dayExposure.toString(),
            estimateMicros: parsed.estimatedCostMicros,
          },
        );
      }

      const attemptId = this.#idFactory("att");
      const attemptNumber = (key?.latestAttemptNumber ?? 0) + 1;
      const expiresAt = reservationDeadline(nowMs, policy.reservationTtlMs);
      const reservation: UnhashedLedgerEvent = {
        schemaVersion: 1,
        sequence: state.eventCount + 1,
        eventId: this.#idFactory("evt"),
        type: "call_reserved",
        recordedAt: now.toISOString(),
        payload: {
          attemptId,
          attemptNumber,
          logicalKey: parsed.logicalKey,
          runId: parsed.runId,
          estimatedCostMicros: parsed.estimatedCostMicros,
          reservedAt: now.toISOString(),
          expiresAt,
          policyRevision: policy.revision,
          provider: parsed.provider,
        },
      };
      await transaction.append([reservation]);
      const attempt = transaction.state.attempts.get(attemptId);
      if (attempt === undefined) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "Reservation append did not replay",
        );
      }
      return attempt;
    });
  }

  public async markDispatched(input: {
    readonly attemptId: string;
  }): Promise<void> {
    const parsed = z
      .object({ attemptId: identifierSchema })
      .strict()
      .parse(input);
    const expired = await this.store.transact(async (transaction) => {
      const attempt = transaction.state.attempts.get(parsed.attemptId);
      if (attempt === undefined) {
        throw new LedgerError("NOT_FOUND", "Attempt was not found", parsed);
      }
      const now = this.#clock();
      if (isExpiryDue(attempt, now.getTime())) {
        await transaction.append([
          {
            schemaVersion: 1,
            sequence: transaction.state.eventCount + 1,
            eventId: this.#idFactory("evt"),
            type: "reservation_expired",
            recordedAt: now.toISOString(),
            payload: { attemptId: attempt.attemptId },
          },
        ]);
        return true;
      }
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory("evt"),
          type: "call_dispatched",
          recordedAt: now.toISOString(),
          payload: { attemptId: attempt.attemptId, ownerPid: process.pid },
        },
      ]);
      return false;
    });
    if (expired) {
      throw new LedgerError(
        "RESERVATION_EXPIRED",
        "The reservation expired before dispatch",
        { attemptId: parsed.attemptId },
      );
    }
  }

  public async markInconclusive(input: {
    readonly attemptId: string;
    readonly reason:
      "timeout" | "transport_error" | "process_handover" | "unknown";
  }): Promise<void> {
    const parsed = z
      .object({
        attemptId: identifierSchema,
        reason: z.enum([
          "timeout",
          "transport_error",
          "process_handover",
          "unknown",
        ]),
      })
      .strict()
      .parse(input);
    await this.store.transact(async (transaction) => {
      const attempt = transaction.state.attempts.get(parsed.attemptId);
      if (attempt === undefined) {
        throw new LedgerError("NOT_FOUND", "Attempt was not found", {
          attemptId: parsed.attemptId,
        });
      }
      if (
        parsed.reason === "process_handover" &&
        (attempt.dispatchedByPid === undefined ||
          isLocalProcessAlive(attempt.dispatchedByPid) !== false)
      ) {
        throw new LedgerError(
          "INVALID_TRANSITION",
          "Process handover requires the recorded dispatch owner to be absent",
          {
            attemptId: attempt.attemptId,
            ownerPid: attempt.dispatchedByPid,
          },
        );
      }
      if (
        parsed.reason !== "process_handover" &&
        attempt.dispatchedByPid !== process.pid
      ) {
        throw new LedgerError(
          "INVALID_TRANSITION",
          "Only the recorded dispatch owner may report its timeout or transport outcome",
          {
            attemptId: attempt.attemptId,
            ownerPid: attempt.dispatchedByPid,
            reporterPid: process.pid,
          },
        );
      }
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory("evt"),
          type: "call_inconclusive",
          recordedAt: this.#clock().toISOString(),
          payload: parsed,
        },
      ]);
    });
  }

  public async recordEvidence(input: EvidenceInput): Promise<string> {
    const parsed = evidenceInputSchema.parse(input);
    return this.store.transact(async (transaction) => {
      const evidenceId = parsed.evidenceId ?? this.#idFactory("ev");
      const existing = transaction.state.evidence.get(evidenceId);
      if (existing !== undefined) {
        const sameProvider =
          (existing.provider === undefined && parsed.provider === undefined) ||
          (existing.provider !== undefined &&
            parsed.provider !== undefined &&
            existing.provider.providerId === parsed.provider.providerId &&
            existing.provider.accountScope === parsed.provider.accountScope &&
            existing.provider.lookupKey === parsed.provider.lookupKey);
        if (
          existing.attemptId === parsed.attemptId &&
          existing.kind === parsed.kind &&
          existing.measuredCostMicros === parsed.measuredCostMicros &&
          existing.verdict === parsed.verdict &&
          existing.windowStart === parsed.windowStart &&
          existing.windowEnd === parsed.windowEnd &&
          existing.reference === parsed.reference &&
          existing.digest === parsed.digest &&
          existing.recordedBy === parsed.recordedBy &&
          sameProvider
        ) {
          return evidenceId;
        }
        throw new LedgerError(
          "IDEMPOTENCY_CONFLICT",
          "Evidence identifier already exists with different contents",
          { evidenceId },
        );
      }
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory("evt"),
          type: "evidence_recorded",
          recordedAt: this.#clock().toISOString(),
          payload: {
            evidenceId,
            ...(parsed.attemptId === undefined
              ? {}
              : { attemptId: parsed.attemptId }),
            kind: parsed.kind,
            ...(parsed.provider === undefined
              ? {}
              : { provider: parsed.provider }),
            ...(parsed.windowStart === undefined
              ? {}
              : { windowStart: parsed.windowStart }),
            ...(parsed.windowEnd === undefined
              ? {}
              : { windowEnd: parsed.windowEnd }),
            ...(parsed.measuredCostMicros === undefined
              ? {}
              : { measuredCostMicros: parsed.measuredCostMicros }),
            ...(parsed.verdict === undefined
              ? {}
              : { verdict: parsed.verdict }),
            reference: parsed.reference,
            digest: parsed.digest,
            recordedBy: parsed.recordedBy,
          },
        },
      ]);
      return evidenceId;
    });
  }

  public async resolve(input: {
    readonly attemptId: string;
    readonly decision: ResolutionDecision;
  }): Promise<AttemptState> {
    const parsed = z
      .object({
        attemptId: identifierSchema,
        decision: resolutionDecisionSchema,
      })
      .strict()
      .parse(input);
    return this.store.transact(async (transaction) => {
      const attempt = transaction.state.attempts.get(parsed.attemptId);
      if (attempt === undefined) {
        throw new LedgerError("NOT_FOUND", "Attempt was not found", {
          attemptId: parsed.attemptId,
        });
      }
      if (attempt.decision !== undefined) {
        const normalizedExisting =
          attempt.decision.outcome === "not_sent"
            ? { ...attempt.decision, costMicros: 0 }
            : attempt.decision;
        const normalizedRequested =
          parsed.decision.outcome === "not_sent"
            ? { ...parsed.decision, costMicros: 0 }
            : parsed.decision;
        if (
          JSON.stringify(normalizedExisting) ===
          JSON.stringify(normalizedRequested)
        ) {
          return attempt;
        }
        throw new LedgerError(
          "CONFLICTING_RESOLUTION",
          "Attempt is already resolved with a different decision",
          { attemptId: parsed.attemptId },
        );
      }
      const evidence = parsed.decision.evidenceIds.map((evidenceId) => {
        const item = transaction.state.evidence.get(evidenceId);
        if (item === undefined) {
          throw new LedgerError(
            "RECONCILIATION_EVIDENCE_REQUIRED",
            "Resolution cites evidence that is not recorded",
            { evidenceId },
          );
        }
        if (
          parsed.decision.outcome !== "settled_assumed" &&
          item.attemptId !== attempt.attemptId
        ) {
          throw new LedgerError(
            "RECONCILIATION_EVIDENCE_REQUIRED",
            "Resolution evidence is not bound to this attempt",
            { evidenceId, attemptId: item.attemptId },
          );
        }
        if (
          parsed.decision.outcome !== "settled_assumed" &&
          (item.provider === undefined ||
            !sameProviderIdentity(item.provider, attempt.provider))
        ) {
          throw new LedgerError(
            "RECONCILIATION_EVIDENCE_REQUIRED",
            "Resolution evidence provider identity does not match the attempt",
            { evidenceId },
          );
        }
        return item;
      });

      if (parsed.decision.outcome === "settled_measured") {
        const measured = evidence.some(
          (item) =>
            (item.kind === "provider_response" ||
              item.kind === "late_response" ||
              item.kind === "provider_lookup") &&
            item.verdict === "measured" &&
            item.measuredCostMicros === parsed.decision.costMicros,
        );
        if (!measured) {
          throw new LedgerError(
            "RECONCILIATION_EVIDENCE_REQUIRED",
            "Measured settlement requires matching attempt-specific usage evidence",
          );
        }
      } else if (parsed.decision.outcome === "settled_assumed") {
        if (parsed.decision.costMicros !== attempt.estimatedCostMicros) {
          throw new LedgerError(
            "VALIDATION_ERROR",
            "Assumed settlement must use the reserved amount",
          );
        }
      } else {
        const supportsNotSent = evidence.some(
          (item) =>
            (parsed.decision.decidedBy === "provider_lookup" &&
              item.kind === "provider_lookup" &&
              item.verdict === "not_sent") ||
            (parsed.decision.decidedBy === "provider_response" &&
              item.kind === "provider_response" &&
              item.verdict === "not_sent") ||
            (parsed.decision.decidedBy === "late_response" &&
              item.kind === "late_response" &&
              item.verdict === "not_sent") ||
            (parsed.decision.decidedBy === "operator" &&
              (item.kind === "operator_attestation" ||
                item.kind === "transport_log")),
        );
        if (!supportsNotSent) {
          throw new LedgerError(
            "RECONCILIATION_EVIDENCE_REQUIRED",
            "Not-sent resolution requires lookup proof or explicit non-aggregate attestation",
          );
        }
        if (
          parsed.decision.decidedBy === "operator" &&
          attempt.status !== "RESERVED" &&
          (attempt.status !== "INCONCLUSIVE" ||
            attempt.inconclusiveReason !== "process_handover")
        ) {
          throw new LedgerError(
            "INVALID_TRANSITION",
            "Operator not-sent decisions after dispatch require a fenced process handover",
            { attemptId: attempt.attemptId, status: attempt.status },
          );
        }
      }

      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory("evt"),
          type: "call_resolved",
          recordedAt: this.#clock().toISOString(),
          payload: parsed,
        },
      ]);
      const resolved = transaction.state.attempts.get(parsed.attemptId);
      if (resolved === undefined) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "Resolution append did not replay",
        );
      }
      return resolved;
    });
  }

  public async reconcileWith(input: {
    readonly attemptId: string;
    readonly adapter: ProviderAdapter;
  }): Promise<
    | { readonly status: "manual_required" }
    | { readonly status: "pending" | "unknown" }
    | {
        readonly status: "resolved";
        readonly outcome: "settled_measured" | "not_sent";
      }
  > {
    const state = await this.store.read();
    const attempt = state.attempts.get(input.attemptId);
    if (attempt === undefined) {
      throw new LedgerError("NOT_FOUND", "Attempt was not found", {
        attemptId: input.attemptId,
      });
    }
    if (
      input.adapter.providerId !== attempt.provider.providerId ||
      input.adapter.accountScope !== attempt.provider.accountScope
    ) {
      throw new LedgerError(
        "RECONCILIATION_EVIDENCE_REQUIRED",
        "Reconciler provider identity does not match the attempt",
        { attemptId: input.attemptId },
      );
    }
    if (!hasLookup(input.adapter)) return { status: "manual_required" };
    if (attempt.status === "SETTLED") {
      if (
        attempt.decision?.decidedBy === "provider_lookup" &&
        (attempt.decision.outcome === "settled_measured" ||
          attempt.decision.outcome === "not_sent")
      ) {
        return { status: "resolved", outcome: attempt.decision.outcome };
      }
      throw new LedgerError(
        "CONFLICTING_RESOLUTION",
        "Attempt is already settled by another reconciliation path",
        { attemptId: attempt.attemptId },
      );
    }
    if (attempt.status !== "INCONCLUSIVE") {
      throw new LedgerError(
        "INVALID_TRANSITION",
        "Automatic lookup requires an inconclusive attempt; a handover must first fence the original worker",
        { attemptId: attempt.attemptId, status: attempt.status },
      );
    }
    if (attempt.inconclusiveReason === "unknown") {
      throw new LedgerError(
        "INVALID_TRANSITION",
        "Automatic lookup requires a concrete timeout, transport, or fenced handover reason",
        { attemptId: attempt.attemptId },
      );
    }

    const rawResult = await input.adapter.lookup({
      attemptId: attempt.attemptId,
      logicalKey: attempt.logicalKey,
      lookupKey: attempt.provider.lookupKey,
    });
    const parsedResult = lookupResultSchema.safeParse(rawResult);
    if (!parsedResult.success) {
      throw new LedgerError(
        "VALIDATION_ERROR",
        "Provider returned an invalid lookup result",
      );
    }
    const result = parsedResult.data;
    const digest = createHash("sha256")
      .update(JSON.stringify(result), "utf8")
      .digest("hex");
    const evidenceId = `ev_lookup_${createHash("sha256")
      .update(JSON.stringify([attempt.attemptId, digest]), "utf8")
      .digest("hex")
      .slice(0, 48)}`;
    const reconcilerActor = internalActor(
      "reconciler",
      input.adapter.providerId,
    );
    const decision: ResolutionDecision | undefined =
      result.kind === "measured"
        ? {
            outcome: "settled_measured",
            decidedBy: "provider_lookup",
            actor: reconcilerActor,
            rationale: "Provider lookup returned measured usage",
            evidenceIds: [evidenceId],
            costMicros: result.costMicros,
          }
        : result.kind === "not_sent"
          ? {
              outcome: "not_sent",
              decidedBy: "provider_lookup",
              actor: reconcilerActor,
              rationale: "Provider lookup proved the request was not sent",
              evidenceIds: [evidenceId],
              costMicros: 0,
            }
          : undefined;
    return this.store.transact(async (transaction) => {
      const current = transaction.state.attempts.get(attempt.attemptId);
      if (current === undefined) {
        throw new LedgerError("NOT_FOUND", "Attempt was not found", {
          attemptId: attempt.attemptId,
        });
      }
      if (!sameProviderIdentity(current.provider, attempt.provider)) {
        throw new LedgerError(
          "RECONCILIATION_EVIDENCE_REQUIRED",
          "Attempt provider identity changed during reconciliation",
        );
      }
      if (current.status !== attempt.status) {
        if (
          decision !== undefined &&
          current.decision !== undefined &&
          JSON.stringify(current.decision) === JSON.stringify(decision)
        ) {
          return { status: "resolved", outcome: decision.outcome };
        }
        throw new LedgerError(
          "INVALID_TRANSITION",
          "Attempt state changed while provider reconciliation was in flight",
          {
            attemptId: current.attemptId,
            observedStatus: attempt.status,
            currentStatus: current.status,
          },
        );
      }
      const events: UnhashedLedgerEvent[] = [];
      const existingEvidence = transaction.state.evidence.get(evidenceId);
      if (existingEvidence === undefined) {
        events.push({
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory("evt"),
          type: "evidence_recorded",
          recordedAt: this.#clock().toISOString(),
          payload: {
            evidenceId,
            attemptId: current.attemptId,
            kind: "provider_lookup",
            provider: current.provider,
            ...(result.kind === "measured"
              ? { measuredCostMicros: result.costMicros }
              : {}),
            verdict: result.kind,
            reference: result.reference,
            digest,
            recordedBy: reconcilerActor,
          },
        });
      } else if (
        existingEvidence.attemptId !== current.attemptId ||
        existingEvidence.kind !== "provider_lookup" ||
        existingEvidence.verdict !== result.kind ||
        existingEvidence.reference !== result.reference ||
        existingEvidence.digest !== digest ||
        existingEvidence.measuredCostMicros !==
          (result.kind === "measured" ? result.costMicros : undefined) ||
        existingEvidence.provider === undefined ||
        !sameProviderIdentity(existingEvidence.provider, current.provider)
      ) {
        throw new LedgerError(
          "IDEMPOTENCY_CONFLICT",
          "Stable lookup evidence identifier has different contents",
          { evidenceId },
        );
      }

      if (result.kind === "pending" || result.kind === "unknown") {
        await transaction.append(events);
        return { status: result.kind };
      }
      if (decision === undefined) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "Terminal reconciliation decision was not constructed",
        );
      }
      if (current.decision !== undefined) {
        if (JSON.stringify(current.decision) !== JSON.stringify(decision)) {
          throw new LedgerError(
            "CONFLICTING_RESOLUTION",
            "Attempt is already resolved with a different decision",
            { attemptId: current.attemptId },
          );
        }
      } else {
        events.push({
          schemaVersion: 1,
          sequence: transaction.state.eventCount + events.length + 1,
          eventId: this.#idFactory("evt"),
          type: "call_resolved",
          recordedAt: this.#clock().toISOString(),
          payload: { attemptId: current.attemptId, decision },
        });
      }
      await transaction.append(events);
      return result.kind === "measured"
        ? { status: "resolved", outcome: "settled_measured" }
        : { status: "resolved", outcome: "not_sent" };
    });
  }

  public async authorizeAndReserveRetry(input: {
    readonly attemptId: string;
    readonly actor: string;
    readonly rationale: string;
    readonly evidenceIds: readonly string[];
    readonly acceptPossibleDoubleCharge: true;
    readonly reservation: {
      readonly runId: string;
      readonly estimatedCostMicros: number;
      readonly provider: ProviderIdentity;
      readonly policy: PolicySelection;
    };
  }): Promise<AttemptState> {
    const parsed = z
      .object({
        attemptId: identifierSchema,
        actor: identifierSchema,
        rationale: z.string().min(1).max(2_000),
        evidenceIds: z.array(identifierSchema).min(1),
        acceptPossibleDoubleCharge: z.literal(true),
        reservation: z
          .object({
            runId: identifierSchema,
            estimatedCostMicros: moneyMicrosSchema,
            provider: providerIdentitySchema,
            policy: policySelectionSchema,
          })
          .strict(),
      })
      .strict()
      .parse(input);

    return this.store.transact(async (transaction) => {
      const state = transaction.state;
      const attempt = state.attempts.get(parsed.attemptId);
      if (attempt === undefined) {
        throw new LedgerError("NOT_FOUND", "Attempt was not found", {
          attemptId: parsed.attemptId,
        });
      }
      if (attempt.status !== "INCONCLUSIVE") {
        throw new LedgerError(
          "INVALID_TRANSITION",
          "Possible-double-charge retry requires an inconclusive attempt",
          { attemptId: attempt.attemptId, status: attempt.status },
        );
      }
      const key = state.logicalKeys.get(attempt.logicalKey);
      const now = this.#clock();
      const expiryEvents = this.#expiryEvents(state, now);
      const attemptsForKey = [...state.attempts.values()].filter(
        (candidate) => candidate.logicalKey === attempt.logicalKey,
      );
      const latestInconclusive = attemptsForKey
        .filter((candidate) => candidate.status === "INCONCLUSIVE")
        .sort((left, right) => right.attemptNumber - left.attemptNumber)[0];
      const laterBlocking = attemptsForKey.some(
        (candidate) =>
          candidate.attemptNumber > attempt.attemptNumber &&
          ((candidate.status === "RESERVED" &&
            !isExpiryDue(candidate, now.getTime())) ||
            candidate.status === "DISPATCHED" ||
            candidate.status === "INCONCLUSIVE" ||
            (candidate.status === "SETTLED" &&
              candidate.decision?.outcome !== "not_sent")),
      );
      if (
        latestInconclusive?.attemptId !== attempt.attemptId ||
        laterBlocking
      ) {
        throw new LedgerError(
          "IDEMPOTENCY_CONFLICT",
          "Retry authorization must target the latest unresolved attempt and cannot bypass a later charge or active attempt",
          { attemptId: attempt.attemptId },
        );
      }
      for (const evidenceId of parsed.evidenceIds) {
        if (!state.evidence.has(evidenceId)) {
          throw new LedgerError(
            "RECONCILIATION_EVIDENCE_REQUIRED",
            "Retry authorization cites evidence that is not recorded",
            { evidenceId },
          );
        }
      }
      const policy = currentPolicy(state);
      assertProviderIdentityUnused(state, parsed.reservation.provider);
      if (
        parsed.reservation.policy.mode === "exact" &&
        parsed.reservation.policy.revision !== policy.revision
      ) {
        throw new LedgerError(
          "POLICY_REVISION_MISMATCH",
          "The requested cap-policy revision is no longer current",
          {
            requestedRevision: parsed.reservation.policy.revision,
            currentRevision: policy.revision,
          },
        );
      }
      const estimate = BigInt(parsed.reservation.estimatedCostMicros);
      const runExposure = effectiveExposure(
        state,
        { runId: parsed.reservation.runId },
        now.getTime(),
      );
      if (runExposure + estimate > BigInt(policy.runCapMicros)) {
        throw new LedgerError(
          "CAP_EXCEEDED",
          "The per-run cap would be exceeded",
          {
            dimension: "run",
          },
        );
      }
      const dayCapTimezone = policy.dayCapTimezone ?? "UTC";
      const day = calendarDay(now, dayCapTimezone);
      const dayExposure = effectiveExposure(
        state,
        { day, timeZone: dayCapTimezone },
        now.getTime(),
      );
      if (dayExposure + estimate > BigInt(policy.dayCapMicros)) {
        throw new LedgerError(
          "CAP_EXCEEDED",
          "The configured day cap would be exceeded",
          {
            dimension: "day",
          },
        );
      }

      const authorizationSequence = state.eventCount + expiryEvents.length + 1;
      const nextAttemptId = this.#idFactory("att");
      const retryEvent: UnhashedLedgerEvent = {
        schemaVersion: 1,
        sequence: authorizationSequence,
        eventId: this.#idFactory("evt"),
        type: "retry_authorized",
        recordedAt: now.toISOString(),
        payload: {
          attemptId: attempt.attemptId,
          actor: parsed.actor,
          rationale: parsed.rationale,
          evidenceIds: parsed.evidenceIds,
          acceptPossibleDoubleCharge: true,
        },
      };
      const reservationEvent: UnhashedLedgerEvent = {
        schemaVersion: 1,
        sequence: authorizationSequence + 1,
        eventId: this.#idFactory("evt"),
        type: "call_reserved",
        recordedAt: now.toISOString(),
        payload: {
          attemptId: nextAttemptId,
          attemptNumber:
            (key?.latestAttemptNumber ?? attempt.attemptNumber) + 1,
          logicalKey: attempt.logicalKey,
          runId: parsed.reservation.runId,
          estimatedCostMicros: parsed.reservation.estimatedCostMicros,
          reservedAt: now.toISOString(),
          expiresAt: reservationDeadline(
            now.getTime(),
            policy.reservationTtlMs,
          ),
          policyRevision: policy.revision,
          provider: parsed.reservation.provider,
        },
      };
      await transaction.append([...expiryEvents, retryEvent, reservationEvent]);
      const reserved = transaction.state.attempts.get(nextAttemptId);
      if (reserved === undefined) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "Retry reservation did not replay",
        );
      }
      return reserved;
    });
  }

  public async expire(): Promise<readonly string[]> {
    return this.store.transact(async (transaction) => {
      const events = this.#expiryEvents(transaction.state, this.#clock());
      await transaction.append(events);
      return events.map((event) => {
        if (event.type !== "reservation_expired") {
          throw new LedgerError(
            "INTEGRITY_ERROR",
            "Unexpected expiry event type",
          );
        }
        return event.payload.attemptId;
      });
    });
  }

  public async status(): Promise<LedgerStatus> {
    const state = await this.store.read();
    const now = this.#clock();
    const currentDayTimezone = state.policy?.dayCapTimezone ?? "UTC";
    const currentDay = calendarDay(now, currentDayTimezone);
    const runExposureMicros = new Map<string, bigint>();
    const expiryEligibleAttemptIds: string[] = [];
    let currentDayExposureMicros = 0n;
    for (const attempt of state.attempts.values()) {
      if (isExpiryDue(attempt, now.getTime())) {
        expiryEligibleAttemptIds.push(attempt.attemptId);
      }
      runExposureMicros.set(
        attempt.runId,
        (runExposureMicros.get(attempt.runId) ?? 0n) +
          attempt.effectiveCostMicros,
      );
      if (
        calendarDay(new Date(attempt.reservedAt), currentDayTimezone) ===
        currentDay
      ) {
        currentDayExposureMicros += attempt.effectiveCostMicros;
      }
    }
    const overCap =
      state.policy !== undefined &&
      (currentDayExposureMicros > BigInt(state.policy.dayCapMicros) ||
        [...runExposureMicros.values()].some(
          (exposure) => exposure > BigInt(state.policy?.runCapMicros ?? 0),
        ));
    return {
      ...state,
      currentDay,
      currentDayTimezone,
      currentDayExposureMicros,
      runExposureMicros,
      expiryEligibleAttemptIds,
      overCap,
    };
  }

  public static toJsonStatus(status: LedgerStatus): JsonLedgerStatus {
    return {
      ...(status.ledgerId === undefined ? {} : { ledgerId: status.ledgerId }),
      ...(status.currency === undefined ? {} : { currency: status.currency }),
      ...(status.policy === undefined ? {} : { policy: status.policy }),
      eventCount: status.eventCount,
      headHash: status.headHash,
      currentDay: status.currentDay,
      currentDayTimezone: status.currentDayTimezone,
      currentDayExposureMicros: status.currentDayExposureMicros.toString(),
      runExposureMicros: Object.fromEntries(
        [...status.runExposureMicros].map(([runId, exposure]) => [
          runId,
          exposure.toString(),
        ]),
      ),
      expiryEligibleAttemptIds: status.expiryEligibleAttemptIds,
      overCap: status.overCap,
      attempts: [...status.attempts.values()].map((attempt) => ({
        attemptId: attempt.attemptId,
        logicalKey: attempt.logicalKey,
        runId: attempt.runId,
        status: attempt.status,
        effectiveCostMicros: attempt.effectiveCostMicros.toString(),
      })),
    };
  }

  public async verify(): Promise<VerificationResult> {
    return this.store.verify();
  }
}
