import { LedgerError } from "./errors.js";
import { GENESIS_HASH, calculateEventHash, withoutHash } from "./hash.js";
import {
  ledgerEventSchema,
  type LedgerEvent,
  type Policy,
  type ProviderIdentity,
  type ResolutionDecision,
} from "./schema.js";

export type AttemptStatus =
  "RESERVED" | "DISPATCHED" | "INCONCLUSIVE" | "SETTLED" | "EXPIRED";

export interface AttemptState {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly logicalKey: string;
  readonly runId: string;
  readonly estimatedCostMicros: number;
  readonly reservedAt: string;
  readonly expiresAt: string;
  readonly policyRevision: number;
  readonly provider: ProviderIdentity;
  status: AttemptStatus;
  effectiveCostMicros: bigint;
  decision?: ResolutionDecision;
  retryAuthorized: boolean;
  dispatchedByPid?: number;
  inconclusiveReason?:
    "timeout" | "transport_error" | "process_handover" | "unknown";
}

export type ReservationPermission =
  "allowed_safe" | "allowed_authorized" | "blocked_active" | "blocked_charged";

export interface LogicalKeyState {
  latestAttemptNumber: number;
  reservationPermission: ReservationPermission;
}

export interface EvidenceState {
  readonly evidenceId: string;
  readonly attemptId?: string;
  readonly kind:
    | "provider_response"
    | "late_response"
    | "provider_lookup"
    | "aggregate_usage"
    | "operator_attestation"
    | "transport_log";
  readonly measuredCostMicros?: number;
  readonly verdict?: "measured" | "not_sent" | "pending" | "unknown";
  readonly provider?: ProviderIdentity;
  readonly windowStart?: string;
  readonly windowEnd?: string;
  readonly reference: string;
  readonly digest: string;
  readonly recordedBy: string;
}

function recomputeLogicalKey(state: LedgerState, logicalKey: string): void {
  const attempts = (state.attemptIdsByLogicalKey.get(logicalKey) ?? [])
    .map((attemptId) => state.attempts.get(attemptId))
    .filter((attempt): attempt is AttemptState => attempt !== undefined);
  if (attempts.length === 0) return;
  const latestAttemptNumber = Math.max(
    ...attempts.map((attempt) => attempt.attemptNumber),
  );
  let reservationPermission: ReservationPermission;
  if (
    attempts.some(
      (attempt) =>
        attempt.status === "RESERVED" || attempt.status === "DISPATCHED",
    )
  ) {
    reservationPermission = "blocked_active";
  } else if (
    attempts.some(
      (attempt) => attempt.status === "INCONCLUSIVE" && attempt.retryAuthorized,
    )
  ) {
    reservationPermission = "allowed_authorized";
  } else if (attempts.some((attempt) => attempt.status === "INCONCLUSIVE")) {
    reservationPermission = "blocked_active";
  } else if (
    attempts.some(
      (attempt) =>
        attempt.status === "SETTLED" &&
        attempt.decision?.outcome !== "not_sent",
    )
  ) {
    reservationPermission = "blocked_charged";
  } else {
    reservationPermission = "allowed_safe";
  }
  state.logicalKeys.set(logicalKey, {
    latestAttemptNumber,
    reservationPermission,
  });
}

export interface LedgerState {
  ledgerId?: string;
  currency?: string;
  policy?: Policy;
  readonly attempts: Map<string, AttemptState>;
  readonly attemptIdsByLogicalKey: Map<string, string[]>;
  readonly logicalKeys: Map<string, LogicalKeyState>;
  readonly evidence: Map<string, EvidenceState>;
  eventCount: number;
  headHash: string;
}

function integrityError(message: string, line: number): LedgerError {
  return new LedgerError("INTEGRITY_ERROR", message, { line });
}

function transitionError(
  message: string,
  line: number,
  attemptId?: string,
): LedgerError {
  return new LedgerError("INVALID_TRANSITION", message, {
    line,
    ...(attemptId === undefined ? {} : { attemptId }),
  });
}

function getAttempt(
  state: LedgerState,
  attemptId: string,
  line: number,
): AttemptState {
  const attempt = state.attempts.get(attemptId);
  if (attempt === undefined) {
    throw transitionError(
      "Event references an unknown attempt",
      line,
      attemptId,
    );
  }
  return attempt;
}

function ensureStatus(
  attempt: AttemptState,
  allowed: AttemptStatus[],
  line: number,
): void {
  if (!allowed.includes(attempt.status)) {
    throw transitionError(
      `Cannot transition attempt from ${attempt.status}`,
      line,
      attempt.attemptId,
    );
  }
}

function applyEvent(
  state: LedgerState,
  event: LedgerEvent,
  line: number,
): void {
  switch (event.type) {
    case "ledger_initialized": {
      if (state.ledgerId !== undefined) {
        throw transitionError("Ledger must be initialized exactly once", line);
      }
      state.ledgerId = event.payload.ledgerId;
      state.currency = event.payload.currency;
      return;
    }
    case "policy_configured": {
      if (state.ledgerId === undefined) {
        throw transitionError("Ledger must be initialized first", line);
      }
      const expectedRevision = (state.policy?.revision ?? 0) + 1;
      if (event.payload.revision !== expectedRevision) {
        throw transitionError("Policy revision is not consecutive", line);
      }
      state.policy = event.payload;
      return;
    }
    case "call_reserved": {
      if (state.attempts.has(event.payload.attemptId)) {
        throw transitionError(
          "Attempt identifier is duplicated",
          line,
          event.payload.attemptId,
        );
      }
      const key = state.logicalKeys.get(event.payload.logicalKey);
      if (
        key !== undefined &&
        key.reservationPermission !== "allowed_safe" &&
        key.reservationPermission !== "allowed_authorized"
      ) {
        throw transitionError(
          "Logical key is not eligible for another attempt",
          line,
        );
      }
      const expectedAttempt = (key?.latestAttemptNumber ?? 0) + 1;
      if (event.payload.attemptNumber !== expectedAttempt) {
        throw transitionError(
          "Attempt number is not consecutive",
          line,
          event.payload.attemptId,
        );
      }
      state.attempts.set(event.payload.attemptId, {
        ...event.payload,
        status: "RESERVED",
        effectiveCostMicros: BigInt(event.payload.estimatedCostMicros),
        retryAuthorized: false,
      });
      const attemptIds = state.attemptIdsByLogicalKey.get(
        event.payload.logicalKey,
      );
      if (attemptIds === undefined) {
        state.attemptIdsByLogicalKey.set(event.payload.logicalKey, [
          event.payload.attemptId,
        ]);
      } else {
        attemptIds.push(event.payload.attemptId);
      }
      if (key?.reservationPermission === "allowed_authorized") {
        const authorized = [...state.attempts.values()]
          .filter(
            (attempt) =>
              attempt.logicalKey === event.payload.logicalKey &&
              attempt.status === "INCONCLUSIVE" &&
              attempt.retryAuthorized,
          )
          .sort((left, right) => right.attemptNumber - left.attemptNumber)[0];
        if (authorized !== undefined) authorized.retryAuthorized = false;
      }
      recomputeLogicalKey(state, event.payload.logicalKey);
      return;
    }
    case "call_dispatched": {
      const attempt = getAttempt(state, event.payload.attemptId, line);
      ensureStatus(attempt, ["RESERVED"], line);
      attempt.status = "DISPATCHED";
      attempt.dispatchedByPid = event.payload.ownerPid;
      return;
    }
    case "call_inconclusive": {
      const attempt = getAttempt(state, event.payload.attemptId, line);
      ensureStatus(
        attempt,
        event.payload.reason === "process_handover"
          ? ["DISPATCHED", "INCONCLUSIVE"]
          : ["DISPATCHED"],
        line,
      );
      if (
        event.payload.reason === "process_handover" &&
        attempt.inconclusiveReason === "process_handover"
      ) {
        throw transitionError(
          "Process handover is already recorded",
          line,
          attempt.attemptId,
        );
      }
      attempt.status = "INCONCLUSIVE";
      attempt.inconclusiveReason = event.payload.reason;
      return;
    }
    case "evidence_recorded": {
      if (state.evidence.has(event.payload.evidenceId)) {
        throw transitionError("Evidence identifier is duplicated", line);
      }
      if (event.payload.attemptId !== undefined) {
        getAttempt(state, event.payload.attemptId, line);
      }
      state.evidence.set(event.payload.evidenceId, {
        evidenceId: event.payload.evidenceId,
        ...(event.payload.attemptId === undefined
          ? {}
          : { attemptId: event.payload.attemptId }),
        kind: event.payload.kind,
        reference: event.payload.reference,
        digest: event.payload.digest,
        ...(event.payload.provider === undefined
          ? {}
          : { provider: event.payload.provider }),
        ...(event.payload.windowStart === undefined
          ? {}
          : { windowStart: event.payload.windowStart }),
        ...(event.payload.windowEnd === undefined
          ? {}
          : { windowEnd: event.payload.windowEnd }),
        ...(event.payload.measuredCostMicros === undefined
          ? {}
          : { measuredCostMicros: event.payload.measuredCostMicros }),
        ...(event.payload.verdict === undefined
          ? {}
          : { verdict: event.payload.verdict }),
        recordedBy: event.payload.recordedBy,
      });
      return;
    }
    case "call_resolved": {
      const attempt = getAttempt(state, event.payload.attemptId, line);
      const decision = event.payload.decision;
      if (decision.outcome === "not_sent") {
        ensureStatus(attempt, ["RESERVED", "DISPATCHED", "INCONCLUSIVE"], line);
        if (
          decision.decidedBy === "operator" &&
          attempt.status !== "RESERVED" &&
          (attempt.status !== "INCONCLUSIVE" ||
            attempt.inconclusiveReason !== "process_handover")
        ) {
          throw transitionError(
            "Operator not-sent resolution after dispatch lacks a fenced process handover",
            line,
            attempt.attemptId,
          );
        }
      } else {
        ensureStatus(attempt, ["DISPATCHED", "INCONCLUSIVE"], line);
      }
      for (const evidenceId of decision.evidenceIds) {
        if (!state.evidence.has(evidenceId)) {
          throw transitionError(
            `Resolution evidence ${evidenceId} is missing`,
            line,
          );
        }
      }
      const evidence = decision.evidenceIds.map((evidenceId) => {
        const item = state.evidence.get(evidenceId);
        if (item === undefined) {
          throw transitionError(
            `Resolution evidence ${evidenceId} is missing`,
            line,
          );
        }
        if (
          decision.outcome !== "settled_assumed" &&
          (item.attemptId !== attempt.attemptId ||
            item.provider === undefined ||
            item.provider.providerId !== attempt.provider.providerId ||
            item.provider.accountScope !== attempt.provider.accountScope ||
            item.provider.lookupKey !== attempt.provider.lookupKey)
        ) {
          throw transitionError(
            `Resolution evidence ${evidenceId} is not bound to the attempt`,
            line,
            attempt.attemptId,
          );
        }
        return item;
      });
      if (decision.outcome === "settled_measured") {
        const measured = evidence.some(
          (item) =>
            (item.kind === "provider_response" ||
              item.kind === "late_response" ||
              item.kind === "provider_lookup") &&
            item.verdict === "measured" &&
            item.measuredCostMicros === decision.costMicros,
        );
        if (!measured) {
          throw transitionError(
            "Measured settlement lacks matching usage evidence",
            line,
            attempt.attemptId,
          );
        }
      }
      if (
        decision.outcome === "settled_assumed" &&
        decision.costMicros !== attempt.estimatedCostMicros
      ) {
        throw transitionError(
          "Assumed settlement must equal the reservation",
          line,
        );
      }
      if (decision.outcome === "not_sent") {
        const supportsNotSent = evidence.some(
          (item) =>
            (decision.decidedBy === "provider_lookup" &&
              item.kind === "provider_lookup" &&
              item.verdict === "not_sent") ||
            (decision.decidedBy === "provider_response" &&
              item.kind === "provider_response" &&
              item.verdict === "not_sent") ||
            (decision.decidedBy === "late_response" &&
              item.kind === "late_response" &&
              item.verdict === "not_sent") ||
            (decision.decidedBy === "operator" &&
              (item.kind === "operator_attestation" ||
                item.kind === "transport_log")),
        );
        if (!supportsNotSent) {
          throw transitionError(
            "Not-sent resolution lacks compatible evidence",
            line,
            attempt.attemptId,
          );
        }
      }
      attempt.status = "SETTLED";
      attempt.decision = decision;
      attempt.effectiveCostMicros =
        decision.outcome === "not_sent" ? 0n : BigInt(decision.costMicros);
      recomputeLogicalKey(state, attempt.logicalKey);
      return;
    }
    case "retry_authorized": {
      const attempt = getAttempt(state, event.payload.attemptId, line);
      ensureStatus(attempt, ["INCONCLUSIVE"], line);
      if (attempt.retryAuthorized) {
        throw transitionError(
          "Retry is already authorized",
          line,
          attempt.attemptId,
        );
      }
      for (const evidenceId of event.payload.evidenceIds) {
        if (!state.evidence.has(evidenceId)) {
          throw transitionError(
            `Retry evidence ${evidenceId} is missing`,
            line,
          );
        }
      }
      attempt.retryAuthorized = true;
      recomputeLogicalKey(state, attempt.logicalKey);
      return;
    }
    case "reservation_expired": {
      const attempt = getAttempt(state, event.payload.attemptId, line);
      ensureStatus(attempt, ["RESERVED"], line);
      attempt.status = "EXPIRED";
      attempt.effectiveCostMicros = 0n;
      recomputeLogicalKey(state, attempt.logicalKey);
      return;
    }
    case "storage_recovered":
      return;
  }
}

function emptyState(): LedgerState {
  return {
    attempts: new Map(),
    attemptIdsByLogicalKey: new Map(),
    logicalKeys: new Map(),
    evidence: new Map(),
    eventCount: 0,
    headHash: GENESIS_HASH,
  };
}

export function replayEventsFrom(
  state: LedgerState,
  input: readonly LedgerEvent[],
): LedgerState {
  let expectedPreviousHash = state.headHash;
  for (const raw of input) {
    const line = state.eventCount + 1;
    const parsed = ledgerEventSchema.safeParse(raw);
    if (!parsed.success) {
      throw integrityError(
        `Line ${line} does not match the event schema`,
        line,
      );
    }
    const event = parsed.data;
    if (event.sequence !== line) {
      throw integrityError(
        `Line ${line} has sequence ${event.sequence}; expected ${line}`,
        line,
      );
    }
    if (event.previousHash !== expectedPreviousHash) {
      throw integrityError(`Line ${line} has the wrong previous hash`, line);
    }
    const actualHash = calculateEventHash(
      withoutHash(event),
      event.previousHash,
    );
    if (actualHash !== event.hash) {
      throw integrityError(
        `Line ${line} hash does not match its contents`,
        line,
      );
    }
    applyEvent(state, event, line);
    state.eventCount = line;
    state.headHash = event.hash;
    expectedPreviousHash = event.hash;
  }

  return state;
}

export function replayEvents(input: readonly LedgerEvent[]): LedgerState {
  return replayEventsFrom(emptyState(), input);
}

export function exposureFor(
  state: LedgerState,
  filter: { readonly runId?: string; readonly utcDay?: string } = {},
): bigint {
  let total = 0n;
  for (const attempt of state.attempts.values()) {
    if (filter.runId !== undefined && attempt.runId !== filter.runId) {
      continue;
    }
    if (
      filter.utcDay !== undefined &&
      attempt.reservedAt.slice(0, 10) !== filter.utcDay
    ) {
      continue;
    }
    total += attempt.effectiveCostMicros;
  }
  return total;
}
