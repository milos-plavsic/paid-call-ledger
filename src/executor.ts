import { createHash, randomUUID } from "node:crypto";

import type { PaidCallLedger, PolicySelection } from "./ledger.js";
import type { ProviderAdapter, ProviderCallResult } from "./reconciler.js";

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

function digestEvidence(
  reference: string,
  result: ProviderCallResult<unknown>,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ reference, result }), "utf8")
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
  const evidenceId = `ev_${attemptId}_provider_result`;
  const evidenceKind = late ? "late_response" : "provider_response";
  await ledger.recordEvidence({
    evidenceId,
    attemptId,
    kind: evidenceKind,
    provider,
    ...(result.kind === "success"
      ? { measuredCostMicros: result.costMicros }
      : {}),
    reference: result.reference,
    digest: digestEvidence(result.reference, result),
    recordedBy: `adapter:${provider.providerId}`,
  });
  if (result.kind === "success") {
    await ledger.resolve({
      attemptId,
      decision: {
        outcome: "settled_measured",
        decidedBy: late ? "late_response" : "provider_response",
        actor: `adapter:${provider.providerId}`,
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
        decidedBy: "provider_response",
        actor: `adapter:${provider.providerId}`,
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

  const providerPromise = input.adapter.call({
    request: input.request,
    lookupKey,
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

  await input.ledger.markInconclusive({
    attemptId: reservation.attemptId,
    reason: "timeout",
  });
  void providerPromise
    .then(
      async (lateResult) => {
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
  return { status: "inconclusive", attemptId: reservation.attemptId };
}
