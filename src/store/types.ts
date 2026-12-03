import type { LedgerState } from "../domain/replay.js";
import type { LedgerEvent, UnhashedLedgerEvent } from "../domain/schema.js";

export interface LedgerTransaction {
  readonly state: LedgerState;
  append(
    events: readonly UnhashedLedgerEvent[],
  ): Promise<readonly LedgerEvent[]>;
}

export type VerificationResult =
  | {
      readonly ok: true;
      readonly lineCount: number;
      readonly headHash: string;
      readonly checkpointLag: number;
    }
  | {
      readonly ok: false;
      readonly line: number;
      readonly message: string;
    };

export interface LedgerStore {
  transact<T>(
    operation: (transaction: LedgerTransaction) => Promise<T>,
  ): Promise<T>;
  read(): Promise<LedgerState>;
  verify(): Promise<VerificationResult>;
}
