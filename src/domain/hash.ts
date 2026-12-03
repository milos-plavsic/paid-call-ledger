import { createHash } from "node:crypto";

import {
  ledgerEventSchema,
  unhashedLedgerEventSchema,
  type LedgerEvent,
  type UnhashedLedgerEvent,
} from "./schema.js";

export const GENESIS_HASH = "0".repeat(64);

function canonicalize(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON does not support non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== undefined) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  throw new TypeError(`Unsupported canonical JSON value: ${typeof value}`);
}

export function eventHashInput(
  event: UnhashedLedgerEvent,
  previousHash: string,
): string {
  const parsed = unhashedLedgerEventSchema.parse(event);
  return canonicalize({ ...parsed, previousHash });
}

export function calculateEventHash(
  event: UnhashedLedgerEvent,
  previousHash: string,
): string {
  return createHash("sha256")
    .update(eventHashInput(event, previousHash), "utf8")
    .digest("hex");
}

export function hashEvent(
  event: UnhashedLedgerEvent,
  previousHash: string,
): LedgerEvent {
  const parsed = unhashedLedgerEventSchema.parse(event);
  return ledgerEventSchema.parse({
    ...parsed,
    previousHash,
    hash: calculateEventHash(parsed, previousHash),
  });
}

export function withoutHash(event: LedgerEvent): UnhashedLedgerEvent {
  const { previousHash: _previousHash, hash: _hash, ...unhashed } = event;
  return unhashedLedgerEventSchema.parse(unhashed);
}
