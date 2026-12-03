import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { LedgerError } from './domain/errors.js';
import {
  exposureFor,
  type AttemptState,
  type LedgerState,
} from './domain/replay.js';
import {
  moneyMicrosSchema,
  providerIdentitySchema,
  type Policy,
  type ProviderIdentity,
  type UnhashedLedgerEvent,
} from './domain/schema.js';
import type { LedgerStore, VerificationResult } from './store/types.js';

const identifierSchema = z.string().min(1).max(256);
const currencySchema = z.string().regex(/^[A-Z]{3}$/u);
const policyInputSchema = z
  .object({
    runCapMicros: moneyMicrosSchema,
    dayCapMicros: moneyMicrosSchema,
    reservationTtlMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
const policySelectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('latest') }).strict(),
  z
    .object({
      mode: z.literal('exact'),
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

export interface PaidCallLedgerOptions {
  readonly store: LedgerStore;
  readonly clock?: () => Date;
  readonly idFactory?: (prefix: string) => string;
}

export interface LedgerStatus extends LedgerState {
  readonly currentUtcDay: string;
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
  readonly currentUtcDay: string;
  readonly currentDayExposureMicros: string;
  readonly runExposureMicros: Readonly<Record<string, string>>;
  readonly expiryEligibleAttemptIds: readonly string[];
  readonly overCap: boolean;
  readonly attempts: readonly {
    readonly attemptId: string;
    readonly logicalKey: string;
    readonly runId: string;
    readonly status: AttemptState['status'];
    readonly effectiveCostMicros: string;
  }[];
}

function assertInitialized(state: LedgerState): void {
  if (state.ledgerId === undefined) {
    throw new LedgerError('INVALID_TRANSITION', 'The ledger is not initialized');
  }
}

function currentPolicy(state: LedgerState): Policy {
  assertInitialized(state);
  if (state.policy === undefined) {
    throw new LedgerError('INVALID_TRANSITION', 'No cap policy is configured');
  }
  return state.policy;
}

function isExpiryDue(attempt: AttemptState, nowMs: number): boolean {
  return attempt.status === 'RESERVED' && Date.parse(attempt.expiresAt) <= nowMs;
}

function effectiveExposure(
  state: LedgerState,
  filter: { readonly runId?: string; readonly utcDay?: string },
  nowMs: number,
): bigint {
  let total = 0n;
  for (const attempt of state.attempts.values()) {
    if (isExpiryDue(attempt, nowMs)) continue;
    if (filter.runId !== undefined && attempt.runId !== filter.runId) continue;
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

export class PaidCallLedger {
  public readonly store: LedgerStore;
  readonly #clock: () => Date;
  readonly #idFactory: (prefix: string) => string;

  public constructor(options: PaidCallLedgerOptions) {
    this.store = options.store;
    this.#clock = options.clock ?? (() => new Date());
    this.#idFactory = options.idFactory ?? ((prefix) => `${prefix}_${randomUUID()}`);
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
          'INVALID_TRANSITION',
          'The ledger is already initialized with different identity',
        );
      }
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: 1,
          eventId: this.#idFactory('evt'),
          type: 'ledger_initialized',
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
      const policy: Policy = {
        revision: (transaction.state.policy?.revision ?? 0) + 1,
        ...parsed,
      };
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory('evt'),
          type: 'policy_configured',
          recordedAt: this.#clock().toISOString(),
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
        eventId: this.#idFactory('evt'),
        type: 'reservation_expired',
        recordedAt: now.toISOString(),
        payload: { attemptId: attempt.attemptId },
      });
    }
    return events;
  }

  public async reserve(input: ReserveInput): Promise<AttemptState> {
    const parsed = reserveInputSchema.parse(input);
    return this.store.transact(async (transaction) => {
      const state = transaction.state;
      const policy = currentPolicy(state);
      if (
        parsed.policy.mode === 'exact' &&
        parsed.policy.revision !== policy.revision
      ) {
        throw new LedgerError(
          'POLICY_REVISION_MISMATCH',
          'The requested cap-policy revision is no longer current',
          { requestedRevision: parsed.policy.revision, currentRevision: policy.revision },
        );
      }

      const now = this.#clock();
      const expiryEvents = this.#expiryEvents(state, now);
      const key = state.logicalKeys.get(parsed.logicalKey);
      const activeAttempt = [...state.attempts.values()]
        .filter((attempt) => attempt.logicalKey === parsed.logicalKey)
        .sort((left, right) => right.attemptNumber - left.attemptNumber)[0];
      const activeIsDue =
        activeAttempt !== undefined && isExpiryDue(activeAttempt, now.getTime());
      if (
        key !== undefined &&
        key.reservationPermission !== 'allowed_safe' &&
        key.reservationPermission !== 'allowed_authorized' &&
        !activeIsDue
      ) {
        throw new LedgerError(
          'IDEMPOTENCY_CONFLICT',
          'The logical call already has an attempt and is not safe to dispatch again',
          {
            logicalKey: parsed.logicalKey,
            ...(activeAttempt === undefined ? {} : { attemptId: activeAttempt.attemptId }),
          },
        );
      }

      const nowMs = now.getTime();
      const utcDay = now.toISOString().slice(0, 10);
      const estimate = BigInt(parsed.estimatedCostMicros);
      const runExposure = effectiveExposure(
        state,
        { runId: parsed.runId },
        nowMs,
      );
      if (runExposure + estimate > BigInt(policy.runCapMicros)) {
        throw new LedgerError('CAP_EXCEEDED', 'The per-run cap would be exceeded', {
          dimension: 'run',
          capMicros: policy.runCapMicros,
          exposureMicros: runExposure.toString(),
          estimateMicros: parsed.estimatedCostMicros,
        });
      }
      const dayExposure = effectiveExposure(state, { utcDay }, nowMs);
      if (dayExposure + estimate > BigInt(policy.dayCapMicros)) {
        throw new LedgerError('CAP_EXCEEDED', 'The UTC-day cap would be exceeded', {
          dimension: 'day',
          utcDay,
          capMicros: policy.dayCapMicros,
          exposureMicros: dayExposure.toString(),
          estimateMicros: parsed.estimatedCostMicros,
        });
      }

      const attemptId = this.#idFactory('att');
      const attemptNumber = (key?.latestAttemptNumber ?? 0) + 1;
      const reservation: UnhashedLedgerEvent = {
        schemaVersion: 1,
        sequence: state.eventCount + expiryEvents.length + 1,
        eventId: this.#idFactory('evt'),
        type: 'call_reserved',
        recordedAt: now.toISOString(),
        payload: {
          attemptId,
          attemptNumber,
          logicalKey: parsed.logicalKey,
          runId: parsed.runId,
          estimatedCostMicros: parsed.estimatedCostMicros,
          reservedAt: now.toISOString(),
          expiresAt: new Date(nowMs + policy.reservationTtlMs).toISOString(),
          policyRevision: policy.revision,
          provider: parsed.provider,
        },
      };
      await transaction.append([...expiryEvents, reservation]);
      const attempt = transaction.state.attempts.get(attemptId);
      if (attempt === undefined) {
        throw new LedgerError('INTEGRITY_ERROR', 'Reservation append did not replay');
      }
      return attempt;
    });
  }

  public async markDispatched(input: { readonly attemptId: string }): Promise<void> {
    const parsed = z.object({ attemptId: identifierSchema }).strict().parse(input);
    await this.store.transact(async (transaction) => {
      const attempt = transaction.state.attempts.get(parsed.attemptId);
      if (attempt === undefined) {
        throw new LedgerError('NOT_FOUND', 'Attempt was not found', parsed);
      }
      const now = this.#clock();
      if (isExpiryDue(attempt, now.getTime())) {
        await transaction.append([
          {
            schemaVersion: 1,
            sequence: transaction.state.eventCount + 1,
            eventId: this.#idFactory('evt'),
            type: 'reservation_expired',
            recordedAt: now.toISOString(),
            payload: { attemptId: attempt.attemptId },
          },
        ]);
        throw new LedgerError(
          'RESERVATION_EXPIRED',
          'The reservation expired before dispatch',
          { attemptId: attempt.attemptId },
        );
      }
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory('evt'),
          type: 'call_dispatched',
          recordedAt: now.toISOString(),
          payload: { attemptId: attempt.attemptId },
        },
      ]);
    });
  }

  public async markInconclusive(input: {
    readonly attemptId: string;
    readonly reason: 'timeout' | 'transport_error' | 'process_handover' | 'unknown';
  }): Promise<void> {
    const parsed = z
      .object({
        attemptId: identifierSchema,
        reason: z.enum(['timeout', 'transport_error', 'process_handover', 'unknown']),
      })
      .strict()
      .parse(input);
    await this.store.transact(async (transaction) => {
      await transaction.append([
        {
          schemaVersion: 1,
          sequence: transaction.state.eventCount + 1,
          eventId: this.#idFactory('evt'),
          type: 'call_inconclusive',
          recordedAt: this.#clock().toISOString(),
          payload: parsed,
        },
      ]);
    });
  }

  public async expire(): Promise<readonly string[]> {
    return this.store.transact(async (transaction) => {
      const events = this.#expiryEvents(transaction.state, this.#clock());
      await transaction.append(events);
      return events.map((event) => {
        if (event.type !== 'reservation_expired') {
          throw new LedgerError('INTEGRITY_ERROR', 'Unexpected expiry event type');
        }
        return event.payload.attemptId;
      });
    });
  }

  public async status(): Promise<LedgerStatus> {
    const state = await this.store.read();
    const now = this.#clock();
    const currentUtcDay = now.toISOString().slice(0, 10);
    const runIds = new Set([...state.attempts.values()].map((attempt) => attempt.runId));
    const runExposureMicros = new Map(
      [...runIds].map((runId) => [runId, exposureFor(state, { runId })]),
    );
    const currentDayExposureMicros = exposureFor(state, {
      utcDay: currentUtcDay,
    });
    const expiryEligibleAttemptIds = [...state.attempts.values()]
      .filter((attempt) => isExpiryDue(attempt, now.getTime()))
      .map((attempt) => attempt.attemptId);
    const overCap =
      state.policy !== undefined &&
      (currentDayExposureMicros > BigInt(state.policy.dayCapMicros) ||
        [...runExposureMicros.values()].some(
          (exposure) => exposure > BigInt(state.policy?.runCapMicros ?? 0),
        ));
    return {
      ...state,
      currentUtcDay,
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
      currentUtcDay: status.currentUtcDay,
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
