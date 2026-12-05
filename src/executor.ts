import { createHash, randomUUID } from "node:crypto";

import type { PaidCallLedger, PolicySelection } from "./ledger.js";
import { LedgerError } from "./domain/errors.js";
import {
  providerCallResultSchema,
  type ProviderAdapter,
  type ProviderCallResult,
} from "./reconciler.js";

export type PaidCallResult<Response> =
  | {
      readonly status: "settled";
      readonly attemptId: string;
      readonly response: Response;
    }
  | { readonly status: "not_sent"; readonly attemptId: string }
  | { readonly status: "inconclusive"; readonly attemptId: string };

export interface ExecutePaidCallInput<Request, Response> {
  readonly ledger: PaidCallLedger;
  readonly adapter: ProviderAdapter<Request, Response>;
  readonly logicalKey: string;
  readonly runId: string;
  readonly request: Request;
  readonly estimatedCostMicros: number;
  readonly policy: PolicySelection;
  readonly timeoutMs: number;
  readonly attemptTokenFactory?: () => string;
  readonly onBackgroundError?: (error: unknown) => void;
}

function adapterActor(providerId: string): string {
  const actor = `adapter:${providerId}`;
  return actor.length <= 256
    ? actor
    : `adapter:sha256:${createHash("sha256").update(providerId, "utf8").digest("hex")}`;
}

function digestEvidence(result: ProviderCallResult<unknown>): string {
  const billable =
    result.kind === "success"
      ? {
          kind: result.kind,
          costMicros: result.costMicros,
          reference: result.reference,
        }
      : {
          kind: result.kind,
          reason: result.reason,
          reference: result.reference,
        };
  return createHash("sha256")
    .update(JSON.stringify(billable), "utf8")
    .digest("hex");
}

async function settleProviderResult<Response>(
  ledger: PaidCallLedger,
  attemptId: string,
  provider: {
    readonly providerId: string;
    readonly accountScope: string;
    readonly lookupKey: string;
  },
  result: ProviderCallResult<Response>,
  late: boolean,
): Promise<void> {
  const evidenceId = `ev_provider_${createHash("sha256")
    .update(JSON.stringify(attemptId), "utf8")
    .digest("hex")}`;
  const evidenceKind = late ? "late_response" : "provider_response";
  const actor = adapterActor(provider.providerId);
  await ledger.recordEvidence({
    evidenceId,
    attemptId,
    kind: evidenceKind,
    provider,
    ...(result.kind === "success"
      ? { measuredCostMicros: result.costMicros }
      : {}),
    verdict: result.kind === "success" ? "measured" : "not_sent",
    reference: result.reference,
    digest: digestEvidence(result),
    recordedBy: actor,
  });
  if (result.kind === "success") {
    await ledger.resolve({
      attemptId,
      decision: {
        outcome: "settled_measured",
        decidedBy: late ? "late_response" : "provider_response",
        actor,
        rationale: late
          ? "Provider usage arrived after the local timeout"
          : "Provider response included measured usage",
        evidenceIds: [evidenceId],
        costMicros: result.costMicros,
      },
    });
  } else {
    await ledger.resolve({
      attemptId,
      decision: {
        outcome: "not_sent",
        decidedBy: late ? "late_response" : "provider_response",
        actor,
        rationale: result.reason,
        evidenceIds: [evidenceId],
        costMicros: 0,
      },
    });
  }
}

export async function executePaidCall<Request, Response>(
  input: ExecutePaidCallInput<Request, Response>,
): Promise<PaidCallResult<Response>> {
  if (
    !Number.isSafeInteger(input.timeoutMs) ||
    input.timeoutMs <= 0 ||
    input.timeoutMs > 2_147_483_647
  ) {
    throw new LedgerError(
      "VALIDATION_ERROR",
      "timeoutMs must be an integer between 1 and 2147483647",
    );
  }
  const attemptToken = (input.attemptTokenFactory ?? randomUUID)();
  const lookupKey = input.adapter.lookupKeyFor({
    logicalKey: input.logicalKey,
    attemptToken,
  });
  const provider = {
    providerId: input.adapter.providerId,
    accountScope: input.adapter.accountScope,
    lookupKey,
  };
  const reservation = await input.ledger.reserve({
    logicalKey: input.logicalKey,
    runId: input.runId,
    estimatedCostMicros: input.estimatedCostMicros,
    provider,
    policy: input.policy,
  });
  await input.ledger.markDispatched({ attemptId: reservation.attemptId });

  const providerPromise = Promise.resolve()
    .then(() =>
      input.adapter.call({
        request: input.request,
        lookupKey,
      }),
    )
    .then((result) => {
      const parsed = providerCallResultSchema.safeParse(result);
      if (!parsed.success) {
        throw new LedgerError(
          "VALIDATION_ERROR",
          "Provider returned an invalid call result",
        );
      }
      return parsed.data as ProviderCallResult<Response>;
    });
  const timeout = Symbol("timeout");
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<typeof timeout>((resolve) => {
    timer = setTimeout(() => resolve(timeout), input.timeoutMs);
  });

  let raced: ProviderCallResult<Response> | typeof timeout;
  try {
    raced = await Promise.race([providerPromise, timeoutPromise]);
  } catch {
    if (timer !== undefined) clearTimeout(timer);
    await input.ledger.markInconclusive({
      attemptId: reservation.attemptId,
      reason: "transport_error",
    });
    return { status: "inconclusive", attemptId: reservation.attemptId };
  }
  if (timer !== undefined) clearTimeout(timer);

  if (raced !== timeout) {
    await settleProviderResult(
      input.ledger,
      reservation.attemptId,
      provider,
      raced,
      false,
    );
    return raced.kind === "success"
      ? {
          status: "settled",
          attemptId: reservation.attemptId,
          response: raced.response,
        }
      : { status: "not_sent", attemptId: reservation.attemptId };
  }

  const inconclusiveWrite = input.ledger.markInconclusive({
    attemptId: reservation.attemptId,
    reason: "timeout",
  });
  void providerPromise
    .then(
      async (lateResult) => {
        await inconclusiveWrite.catch(() => undefined);
        await settleProviderResult(
          input.ledger,
          reservation.attemptId,
          provider,
          lateResult,
          true,
        );
      },
      () => undefined,
    )
    .catch((error: unknown) => {
      try {
        input.onBackgroundError?.(error);
      } catch {
        // Observability hooks must not create another unhandled rejection.
      }
    });
  await inconclusiveWrite;
  return { status: "inconclusive", attemptId: reservation.attemptId };
}
