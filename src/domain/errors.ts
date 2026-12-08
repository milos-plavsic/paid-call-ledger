export type LedgerErrorCode =
  | "CAP_EXCEEDED"
  | "CONFLICTING_RESOLUTION"
  | "IDEMPOTENCY_CONFLICT"
  | "INTEGRITY_ERROR"
  | "INVALID_TRANSITION"
  | "LOCK_CORRUPT"
  | "LOCK_STALE"
  | "LOCK_TIMEOUT"
  | "NOT_FOUND"
  | "POLICY_REVISION_MISMATCH"
  | "RECONCILIATION_EVIDENCE_REQUIRED"
  | "RESERVATION_EXPIRED"
  | "VALIDATION_ERROR";

export class LedgerError extends Error {
  public readonly code: LedgerErrorCode;
  public readonly context: Readonly<Record<string, unknown>>;

  public constructor(
    code: LedgerErrorCode,
    message: string,
    context: Readonly<Record<string, unknown>> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LedgerError";
    this.code = code;
    this.context = context;
  }
}
