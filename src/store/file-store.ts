import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { LedgerError } from "../domain/errors.js";
import {
  GENESIS_HASH,
  calculateEventHash,
  hashEvent,
  withoutHash,
} from "../domain/hash.js";
import { replayEvents, type LedgerState } from "../domain/replay.js";
import { replayEventsFrom } from "../domain/replay.js";
import {
  ledgerEventSchema,
  type LedgerEvent,
  type UnhashedLedgerEvent,
} from "../domain/schema.js";
import { acquireFileLock } from "./file-lock.js";
import type {
  LedgerStore,
  LedgerTransaction,
  VerificationResult,
} from "./types.js";
import {
  parseSnapshot,
  serializeSnapshot,
  type LedgerSnapshot,
} from "./snapshot.js";

const checkpointSchema = z
  .object({
    schemaVersion: z.literal(1),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    headHash: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

type Checkpoint = z.infer<typeof checkpointSchema>;

const recoveryIntentSchema = z
  .object({
    schemaVersion: z.literal(1),
    checkpoint: checkpointSchema,
    recovery: ledgerEventSchema,
  })
  .strict();

type RecoveryIntent = z.infer<typeof recoveryIntentSchema>;

const appendIntentSchema = z
  .object({
    schemaVersion: z.literal(1),
    checkpoint: checkpointSchema,
    events: z.array(ledgerEventSchema).min(1),
  })
  .strict();

type AppendIntent = z.infer<typeof appendIntentSchema>;

const utf8Decoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

export type FileStoreFaultStage =
  | "after_log_write"
  | "after_log_sync"
  | "after_checkpoint_temp_sync"
  | "after_checkpoint_rename"
  | "after_append_intent"
  | "after_recovery_intent"
  | "after_recovery_truncate"
  | "after_recovery_append";

export interface FileLedgerLockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly retryMinMs?: number;
  readonly retryMaxMs?: number;
  /** @internal Test hook for deterministic contention scheduling. */
  readonly contentionWait?: (suggestedDelayMs: number) => Promise<void>;
  /** @internal Test hook for staging cleanup faults. */
  readonly stagingCleanup?: (path: string) => Promise<void>;
  /** @internal Test hook for ownership-read faults. */
  readonly ownerReadFault?: () => void | Promise<void>;
}

export interface FileLedgerStoreOptions {
  readonly directory: string;
  readonly clock?: () => Date;
  readonly lockOptions?: FileLedgerLockOptions;
  /** @internal Test-only crash-boundary injection. */
  readonly faultInjector?: (stage: FileStoreFaultStage) => void | Promise<void>;
  /** Refresh the derived snapshot after this many committed events. */
  readonly snapshotIntervalEvents?: number;
  /** Secret kept outside the ledger directory; snapshots are ignored without it. */
  readonly snapshotIntegrityKey?: string | Buffer;
}

interface ParsedLog {
  readonly events: LedgerEvent[];
  readonly state: LedgerState;
  readonly partial: Buffer;
  readonly completeByteLength: number;
  readonly checkpointByteLength: number;
}

interface LoadedLedger {
  events: LedgerEvent[];
  state: LedgerState;
}

interface InspectionSnapshot {
  readonly log: Buffer | undefined;
  readonly checkpoint: Buffer | undefined;
  readonly appendIntent: Buffer | undefined;
  readonly recoveryIntent: Buffer | undefined;
  readonly snapshot: Buffer | undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readOptional(path: string): Promise<Buffer | undefined> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    try {
      return await readFile(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
        Date.now() >= deadline
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
}

function isRetryableSharingViolation(error: unknown): boolean {
  const underlying =
    error instanceof LedgerError && error.cause !== undefined
      ? error.cause
      : error;
  if (typeof underlying !== "object" || underlying === null) return false;
  const code = (underlying as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

async function releaseStoreLock(lock: {
  release(): Promise<void>;
}): Promise<void> {
  for (;;) {
    try {
      await lock.release();
      return;
    } catch (error) {
      if (!isRetryableSharingViolation(error)) throw error;
      // The process still owns the canonical token. Dropping the handle would
      // strand a live-PID lock, so fail closed and keep retiring it until the
      // transient sharing violation clears.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

function sameBuffer(
  left: Buffer | undefined,
  right: Buffer | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === undefined && right === undefined;
  }
  return left.equals(right);
}

function decodeOptionalSnapshot(
  raw: Buffer | undefined,
  key: Buffer | undefined,
): LedgerSnapshot | undefined {
  if (raw === undefined || key === undefined) return undefined;
  try {
    return parseSnapshot(utf8Decoder.decode(raw), key);
  } catch {
    return undefined;
  }
}

function firstDivergentSuffixLine(
  present: Buffer,
  expected: Buffer,
  checkpointSequence: number,
): number {
  const comparedLength = Math.min(present.length, expected.length);
  let offset = 0;
  while (offset < comparedLength && present[offset] === expected[offset]) {
    offset += 1;
  }
  let completedLines = 0;
  for (let index = 0; index < offset; index += 1) {
    if (present[index] === 0x0a) completedLines += 1;
  }
  return checkpointSequence + completedLines + 1;
}

async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      process.platform !== "win32" ||
      (code !== "EPERM" && code !== "EACCES")
    ) {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}

async function renameReplacing(source: string, target: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
        Date.now() >= deadline
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
}

function checkpointFor(state: LedgerState): Checkpoint {
  return {
    schemaVersion: 1,
    sequence: state.eventCount,
    headHash: state.headHash,
  };
}

function parseCompleteLines(
  buffer: Buffer,
  checkpointSequence: number,
  cachedSnapshot?: LedgerSnapshot,
): ParsedLog {
  const newline = 0x0a;
  const offsets: number[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === newline) offsets.push(index + 1);
  }
  const completeByteLength = offsets.at(-1) ?? 0;
  const events: LedgerEvent[] = [];
  let expectedPreviousHash = GENESIS_HASH;
  let lineStart = 0;
  for (const [index, lineEnd] of offsets.entries()) {
    let line: string;
    try {
      line = utf8Decoder.decode(buffer.subarray(lineStart, lineEnd - 1));
    } catch (error) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${index + 1} is not valid UTF-8`,
        { line: index + 1 },
        { cause: error },
      );
    }
    lineStart = lineEnd;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (error) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${index + 1} is not valid JSON`,
        { line: index + 1 },
        { cause: error },
      );
    }
    const parsed = ledgerEventSchema.safeParse(json);
    if (!parsed.success) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${index + 1} does not match the event schema`,
        { line: index + 1, issues: parsed.error.issues },
      );
    }
    const event = parsed.data;
    const lineNumber = index + 1;
    if (line !== JSON.stringify(event)) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${lineNumber} is not in canonical ledger JSON encoding`,
        { line: lineNumber },
      );
    }
    if (event.sequence !== lineNumber) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${lineNumber} has sequence ${event.sequence}; expected ${lineNumber}`,
        { line: lineNumber },
      );
    }
    if (event.previousHash !== expectedPreviousHash) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${lineNumber} has the wrong previous hash`,
        { line: lineNumber },
      );
    }
    if (
      calculateEventHash(withoutHash(event), event.previousHash) !== event.hash
    ) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${lineNumber} hash does not match its contents`,
        { line: lineNumber },
      );
    }
    events.push(event);
    expectedPreviousHash = event.hash;
  }
  const snapshotUsable =
    cachedSnapshot !== undefined &&
    cachedSnapshot.sequence <= events.length &&
    (cachedSnapshot.sequence === 0
      ? cachedSnapshot.headHash === GENESIS_HASH
      : events[cachedSnapshot.sequence - 1]?.hash === cachedSnapshot.headHash);
  const state = snapshotUsable
    ? replayEventsFrom(
        cachedSnapshot.state,
        events.slice(cachedSnapshot.sequence),
      )
    : replayEvents(events);
  return {
    events,
    state,
    partial: buffer.subarray(completeByteLength),
    completeByteLength,
    checkpointByteLength:
      checkpointSequence === 0 ? 0 : (offsets[checkpointSequence - 1] ?? -1),
  };
}

export class FileLedgerStore implements LedgerStore {
  readonly #directory: string;
  readonly #logPath: string;
  readonly #checkpointPath: string;
  readonly #appendIntentPath: string;
  readonly #recoveryPath: string;
  readonly #snapshotPath: string;
  readonly #lockPath: string;
  readonly #clock: () => Date;
  readonly #lockOptions: FileLedgerLockOptions;
  readonly #faultInjector:
    ((stage: FileStoreFaultStage) => void | Promise<void>) | undefined;
  readonly #snapshotIntervalEvents: number;
  #nextSnapshotEventCount: number;
  readonly #snapshotIntegrityKey: Buffer | undefined;

  public constructor(options: FileLedgerStoreOptions) {
    this.#directory = options.directory;
    this.#logPath = join(options.directory, "ledger.jsonl");
    this.#checkpointPath = join(options.directory, "head.json");
    this.#appendIntentPath = join(options.directory, "append.json");
    this.#recoveryPath = join(options.directory, "recovery.json");
    this.#snapshotPath = join(options.directory, "snapshot.json");
    this.#lockPath = join(options.directory, ".ledger.lock");
    this.#clock = options.clock ?? (() => new Date());
    this.#lockOptions = options.lockOptions ?? {};
    this.#faultInjector = options.faultInjector;
    this.#snapshotIntervalEvents = z
      .number()
      .int()
      .positive()
      .safe()
      .parse(options.snapshotIntervalEvents ?? 256);
    this.#nextSnapshotEventCount = this.#snapshotIntervalEvents;
    if (options.snapshotIntegrityKey === undefined) {
      this.#snapshotIntegrityKey = undefined;
    } else {
      const key =
        typeof options.snapshotIntegrityKey === "string"
          ? Buffer.from(options.snapshotIntegrityKey, "utf8")
          : Buffer.from(options.snapshotIntegrityKey);
      if (key.length < 16) {
        throw new LedgerError(
          "VALIDATION_ERROR",
          "snapshotIntegrityKey must contain at least 16 bytes",
        );
      }
      this.#snapshotIntegrityKey = key;
    }
  }

  async #captureInspectionSnapshot(): Promise<InspectionSnapshot> {
    for (let attempt = 0; attempt < 256; attempt += 1) {
      const before = await Promise.all([
        readOptional(this.#checkpointPath),
        readOptional(this.#appendIntentPath),
        readOptional(this.#recoveryPath),
        readOptional(this.#snapshotPath),
      ]);
      const log = await readOptional(this.#logPath);
      const lock = await readOptional(this.#lockPath);
      const after = await Promise.all([
        readOptional(this.#checkpointPath),
        readOptional(this.#appendIntentPath),
        readOptional(this.#recoveryPath),
        readOptional(this.#snapshotPath),
      ]);
      const stable = before.every((value, index) =>
        sameBuffer(value, after[index]),
      );
      const appendIntent = after[1];
      const recoveryIntent = after[2];
      const genesisPublicationInProgress =
        lock !== undefined && log !== undefined && after[0] === undefined;
      const durableMutationInProgress =
        lock !== undefined &&
        (appendIntent !== undefined || recoveryIntent !== undefined);
      if (
        stable &&
        ((!genesisPublicationInProgress && !durableMutationInProgress) ||
          attempt === 255)
      ) {
        return {
          log,
          checkpoint: after[0],
          appendIntent,
          recoveryIntent,
          snapshot: after[3],
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new LedgerError(
      "LOCK_TIMEOUT",
      "Could not obtain a stable read-only ledger snapshot",
      { directory: this.#directory },
    );
  }

  #parseCheckpoint(raw: Buffer): Checkpoint {
    let json: unknown;
    try {
      json = JSON.parse(utf8Decoder.decode(raw));
    } catch (error) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The trusted head checkpoint is not valid UTF-8 JSON",
        { line: 1 },
        { cause: error },
      );
    }
    const parsed = checkpointSchema.safeParse(json);
    if (!parsed.success) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The trusted head checkpoint has an invalid schema",
        { line: 1, issues: parsed.error.issues },
      );
    }
    return parsed.data;
  }

  async #readCheckpoint(): Promise<Checkpoint> {
    let raw: Buffer;
    try {
      raw = await readFile(this.#checkpointPath);
    } catch (error) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The trusted head checkpoint is missing or unreadable",
        { line: 1 },
        { cause: error },
      );
    }
    return this.#parseCheckpoint(raw);
  }

  async #writeCheckpoint(
    checkpoint: Checkpoint,
    injectFaults: boolean,
  ): Promise<void> {
    const temporary = join(
      this.#directory,
      `.head.json.tmp-${process.pid}-${randomUUID()}`,
    );
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(checkpoint)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (injectFaults) await this.#faultInjector?.("after_checkpoint_temp_sync");
    await renameReplacing(temporary, this.#checkpointPath);
    await syncDirectory(this.#directory);
    if (injectFaults) await this.#faultInjector?.("after_checkpoint_rename");
  }

  async #writeSnapshot(state: LedgerState): Promise<void> {
    const temporary = join(
      this.#directory,
      `.snapshot.json.tmp-${process.pid}-${randomUUID()}`,
    );
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(
        serializeSnapshot(state, this.#snapshotIntegrityKey!),
        "utf8",
      );
      await handle.sync();
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    } finally {
      await handle.close();
    }
    try {
      await renameReplacing(temporary, this.#snapshotPath);
      await syncDirectory(this.#directory);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  async #refreshSnapshot(state: LedgerState): Promise<void> {
    if (this.#snapshotIntegrityKey === undefined) return;
    if (state.eventCount < this.#nextSnapshotEventCount) {
      return;
    }
    try {
      await this.#writeSnapshot(state);
      this.#nextSnapshotEventCount =
        state.eventCount + this.#snapshotIntervalEvents;
    } catch {
      // The snapshot is only a performance cache. The committed log and
      // checkpoint remain authoritative if cache publication is unavailable.
    }
  }

  async #writeRecoveryIntent(intent: RecoveryIntent): Promise<void> {
    const temporary = join(
      this.#directory,
      `.recovery.json.tmp-${process.pid}-${randomUUID()}`,
    );
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(intent)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameReplacing(temporary, this.#recoveryPath);
    await syncDirectory(this.#directory);
  }

  async #writeAppendIntent(intent: AppendIntent): Promise<void> {
    const temporary = join(
      this.#directory,
      `.append.json.tmp-${process.pid}-${randomUUID()}`,
    );
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(intent)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameReplacing(temporary, this.#appendIntentPath);
    await syncDirectory(this.#directory);
  }

  #parseAppendIntent(raw: Buffer): AppendIntent {
    let json: unknown;
    try {
      json = JSON.parse(utf8Decoder.decode(raw));
    } catch (error) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The durable append intent is unreadable",
        { line: 1 },
        { cause: error },
      );
    }
    const parsed = appendIntentSchema.safeParse(json);
    if (!parsed.success) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The durable append intent has an invalid schema",
        { line: 1, issues: parsed.error.issues },
      );
    }
    return parsed.data;
  }

  async #readAppendIntent(): Promise<AppendIntent> {
    return this.#parseAppendIntent(await readFile(this.#appendIntentPath));
  }

  async #clearAppendIntent(): Promise<void> {
    await unlink(this.#appendIntentPath);
    await syncDirectory(this.#directory);
  }

  async #resumeAppend(): Promise<void> {
    if (!(await exists(this.#appendIntentPath))) return;
    const intent = await this.#readAppendIntent();
    const checkpoint = await this.#readCheckpoint();
    const buffer = await readFile(this.#logPath);
    const parsed = parseCompleteLines(buffer, checkpoint.sequence);
    this.#validateCheckpoint(parsed, checkpoint);

    const baseEvents = parsed.events.slice(0, intent.checkpoint.sequence);
    const baseState = replayEvents(baseEvents);
    if (
      baseState.eventCount !== intent.checkpoint.sequence ||
      baseState.headHash !== intent.checkpoint.headHash
    ) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The append intent is not anchored to the trusted log prefix",
        { line: Math.max(1, intent.checkpoint.sequence) },
      );
    }
    const intendedEvents = [...baseEvents, ...intent.events];
    const intendedState = replayEvents(intendedEvents);
    const intendedCheckpoint = checkpointFor(intendedState);

    if (
      checkpoint.sequence === intendedCheckpoint.sequence &&
      checkpoint.headHash === intendedCheckpoint.headHash
    ) {
      if (
        parsed.events.length !== intendedCheckpoint.sequence ||
        parsed.partial.length > 0
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "The committed append has bytes beyond its durable intent target",
          { line: intendedCheckpoint.sequence + 1 },
        );
      }
      await this.#clearAppendIntent();
      await this.#refreshSnapshot(parsed.state);
      return;
    }
    if (
      checkpoint.sequence !== intent.checkpoint.sequence ||
      checkpoint.headHash !== intent.checkpoint.headHash ||
      parsed.checkpointByteLength < 0
    ) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The append intent does not match the trusted checkpoint",
        { line: Math.max(1, checkpoint.sequence) },
      );
    }

    const presentSuffix = buffer.subarray(parsed.checkpointByteLength);
    const expectedSuffix = Buffer.from(
      intent.events.map((event) => `${JSON.stringify(event)}\n`).join(""),
      "utf8",
    );
    if (
      presentSuffix.length > expectedSuffix.length ||
      !expectedSuffix.subarray(0, presentSuffix.length).equals(presentSuffix)
    ) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The log suffix does not match its durable append intent",
        {
          line: firstDivergentSuffixLine(
            presentSuffix,
            expectedSuffix,
            checkpoint.sequence,
          ),
        },
      );
    }

    const log = await open(this.#logPath, "r+");
    try {
      await log.truncate(parsed.checkpointByteLength);
      await log.sync();
    } finally {
      await log.close();
    }
    await this.#appendHashed(intent.events, false);
    await this.#writeCheckpoint(intendedCheckpoint, false);
    await this.#clearAppendIntent();
    await this.#refreshSnapshot(intendedState);
  }

  #parseRecoveryIntent(raw: Buffer): RecoveryIntent {
    let json: unknown;
    try {
      json = JSON.parse(utf8Decoder.decode(raw));
    } catch (error) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The durable recovery intent is unreadable",
        { line: 1 },
        { cause: error },
      );
    }
    const parsed = recoveryIntentSchema.safeParse(json);
    if (!parsed.success) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The durable recovery intent has an invalid schema",
        { line: 1, issues: parsed.error.issues },
      );
    }
    return parsed.data;
  }

  async #readRecoveryIntent(): Promise<RecoveryIntent> {
    return this.#parseRecoveryIntent(await readFile(this.#recoveryPath));
  }

  async #clearRecoveryIntent(): Promise<void> {
    await unlink(this.#recoveryPath);
    await syncDirectory(this.#directory);
  }

  async #resumeRecovery(): Promise<void> {
    if (!(await exists(this.#recoveryPath))) return;
    const intent = await this.#readRecoveryIntent();
    const checkpoint = await this.#readCheckpoint();
    const buffer = await readFile(this.#logPath);
    const parsed = parseCompleteLines(buffer, checkpoint.sequence);
    this.#validateCheckpoint(parsed, checkpoint);

    const intendedPrefix = parsed.events.slice(0, intent.checkpoint.sequence);
    const intendedPrefixState = replayEvents(intendedPrefix);
    if (
      intendedPrefixState.eventCount !== intent.checkpoint.sequence ||
      intendedPrefixState.headHash !== intent.checkpoint.headHash ||
      intent.recovery.type !== "storage_recovered"
    ) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The recovery intent is not anchored to the trusted log prefix",
        { line: Math.max(1, intent.checkpoint.sequence) },
      );
    }
    const intendedState = replayEvents([...intendedPrefix, intent.recovery]);

    if (checkpoint.sequence === intent.recovery.sequence) {
      const committed = parsed.events[checkpoint.sequence - 1];
      if (committed?.hash !== intent.recovery.hash) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "The recovery checkpoint does not match its durable intent",
          { line: checkpoint.sequence },
        );
      }
      if (
        parsed.partial.length > 0 ||
        parsed.events.length !== checkpoint.sequence
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "The committed recovery has bytes beyond its durable intent target",
          { line: checkpoint.sequence + 1 },
        );
      }
      await this.#clearRecoveryIntent();
      return;
    }
    if (
      checkpoint.sequence !== intent.checkpoint.sequence ||
      checkpoint.headHash !== intent.checkpoint.headHash
    ) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The recovery intent does not match the trusted checkpoint",
        { line: Math.max(1, checkpoint.sequence) },
      );
    }

    if (parsed.checkpointByteLength < 0) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The recovery checkpoint prefix is missing",
        { line: Math.max(1, checkpoint.sequence) },
      );
    }
    const presentSuffix = buffer.subarray(parsed.checkpointByteLength);
    const discardedMatches =
      presentSuffix.length === intent.recovery.payload.discardedBytes &&
      createHash("sha256").update(presentSuffix).digest("hex") ===
        intent.recovery.payload.discardedDigest;
    const expectedRecovery = Buffer.from(
      `${JSON.stringify(intent.recovery)}\n`,
      "utf8",
    );
    const recoveryPrefixMatches =
      presentSuffix.length <= expectedRecovery.length &&
      expectedRecovery.subarray(0, presentSuffix.length).equals(presentSuffix);
    if (!discardedMatches && !recoveryPrefixMatches) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The log suffix changed after its durable recovery intent was written",
        { line: checkpoint.sequence + 1 },
      );
    }
    const log = await open(this.#logPath, "r+");
    try {
      await log.truncate(parsed.checkpointByteLength);
      await log.sync();
    } finally {
      await log.close();
    }
    await this.#appendHashed([intent.recovery]);
    await this.#writeCheckpoint(checkpointFor(intendedState), false);
    await this.#clearRecoveryIntent();
    await this.#refreshSnapshot(intendedState);
  }

  async #ensureGenesis(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const logExists = await exists(this.#logPath);
    const checkpointExists = await exists(this.#checkpointPath);
    if (!logExists && !checkpointExists) {
      const log = await open(this.#logPath, "wx", 0o600);
      try {
        await log.sync();
      } finally {
        await log.close();
      }
      await this.#writeCheckpoint(
        { schemaVersion: 1, sequence: 0, headHash: GENESIS_HASH },
        false,
      );
      return;
    }
    if (!logExists && checkpointExists) {
      const checkpoint = await this.#readCheckpoint();
      if (checkpoint.sequence !== 0 || checkpoint.headHash !== GENESIS_HASH) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "The event log is missing before the trusted checkpoint",
          { line: 1 },
        );
      }
      const log = await open(this.#logPath, "wx", 0o600);
      await log.close();
      return;
    }
    if (logExists && !checkpointExists) {
      const log = await readFile(this.#logPath);
      if (log.length === 0) {
        await this.#writeCheckpoint(
          { schemaVersion: 1, sequence: 0, headHash: GENESIS_HASH },
          false,
        );
        return;
      }
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "A nonempty event log has no trusted head checkpoint",
        { line: 1 },
      );
    }
  }

  #validateCheckpoint(parsed: ParsedLog, checkpoint: Checkpoint): void {
    if (checkpoint.sequence > parsed.events.length) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Trusted line ${checkpoint.sequence} is missing from the event log`,
        { line: parsed.events.length + 1 },
      );
    }
    const anchoredHash =
      checkpoint.sequence === 0
        ? GENESIS_HASH
        : parsed.events[checkpoint.sequence - 1]?.hash;
    if (anchoredHash !== checkpoint.headHash) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${Math.max(1, checkpoint.sequence)} diverges from the trusted checkpoint`,
        { line: Math.max(1, checkpoint.sequence) },
      );
    }
  }

  async #appendHashed(
    events: readonly LedgerEvent[],
    injectFaults = true,
  ): Promise<void> {
    if (events.length === 0) return;
    const handle = await open(this.#logPath, "a", 0o600);
    try {
      await handle.writeFile(
        events.map((event) => `${JSON.stringify(event)}\n`).join(""),
        "utf8",
      );
      if (injectFaults) await this.#faultInjector?.("after_log_write");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (injectFaults) await this.#faultInjector?.("after_log_sync");
  }

  async #recoverPartial(
    buffer: Buffer,
    parsed: ParsedLog,
    checkpoint: Checkpoint,
  ): Promise<LoadedLedger> {
    if (parsed.checkpointByteLength < 0) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The partial log does not contain the trusted checkpoint prefix",
        { line: Math.max(1, checkpoint.sequence) },
      );
    }
    const discarded = buffer.subarray(parsed.checkpointByteLength);
    const quarantineDirectory = join(this.#directory, "quarantine");
    await mkdir(quarantineDirectory, { recursive: true, mode: 0o700 });
    const quarantineFile = `partial-${Date.now()}-${randomUUID()}.bin`;
    const quarantinePath = join(quarantineDirectory, quarantineFile);
    const quarantine = await open(quarantinePath, "wx", 0o600);
    try {
      await quarantine.writeFile(discarded);
      await quarantine.sync();
    } finally {
      await quarantine.close();
    }
    await syncDirectory(quarantineDirectory);
    await syncDirectory(this.#directory);

    const keptEvents = parsed.events.slice(0, checkpoint.sequence);
    const keptState = replayEvents(keptEvents);
    const recovery = hashEvent(
      {
        schemaVersion: 1,
        sequence: keptState.eventCount + 1,
        eventId: `evt_recovery_${randomUUID()}`,
        type: "storage_recovered",
        recordedAt: this.#clock().toISOString(),
        payload: {
          discardedBytes: discarded.length,
          discardedDigest: createHash("sha256").update(discarded).digest("hex"),
          quarantineFile,
        },
      },
      keptState.headHash,
    );
    const recoveredEvents = [...keptEvents, recovery];
    const recoveredState = replayEvents(recoveredEvents);
    await this.#writeRecoveryIntent({
      schemaVersion: 1,
      checkpoint,
      recovery,
    });
    await this.#faultInjector?.("after_recovery_intent");

    const log = await open(this.#logPath, "r+");
    try {
      await log.truncate(parsed.checkpointByteLength);
      await log.sync();
    } finally {
      await log.close();
    }
    await this.#faultInjector?.("after_recovery_truncate");
    await this.#appendHashed([recovery]);
    await this.#faultInjector?.("after_recovery_append");
    await this.#writeCheckpoint(checkpointFor(recoveredState), true);
    await this.#clearRecoveryIntent();
    await this.#refreshSnapshot(recoveredState);
    return { events: recoveredEvents, state: recoveredState };
  }

  async #loadForMutation(): Promise<LoadedLedger> {
    const [
      appendIntentExists,
      recoveryIntentExists,
      logExists,
      checkpointExists,
    ] = await Promise.all([
      exists(this.#appendIntentPath),
      exists(this.#recoveryPath),
      exists(this.#logPath),
      exists(this.#checkpointPath),
    ]);
    if (
      (appendIntentExists || recoveryIntentExists) &&
      (!logExists || !checkpointExists)
    ) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "Ledger data files are missing while a durable intent survives",
        { line: 1 },
      );
    }
    await this.#ensureGenesis();
    await this.#resumeAppend();
    await this.#resumeRecovery();
    const checkpoint = await this.#readCheckpoint();
    const buffer = await readFile(this.#logPath);
    const parsed = parseCompleteLines(buffer, checkpoint.sequence);
    this.#validateCheckpoint(parsed, checkpoint);
    if (parsed.state.eventCount > checkpoint.sequence) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The log has an unframed suffix beyond the trusted checkpoint",
        { line: checkpoint.sequence + 1 },
      );
    }
    if (parsed.partial.length > 0) {
      return this.#recoverPartial(buffer, parsed, checkpoint);
    }
    return { events: parsed.events, state: parsed.state };
  }

  public async transact<T>(
    operation: (transaction: LedgerTransaction) => Promise<T>,
  ): Promise<T> {
    const lock = await acquireFileLock({
      directory: this.#directory,
      ...this.#lockOptions,
    });
    try {
      const loaded = await this.#loadForMutation();
      let active = true;
      let poisoned = false;
      let poisonError: unknown;
      let inFlight: Promise<readonly LedgerEvent[]> | undefined;
      const transaction: LedgerTransaction = {
        get state() {
          return loaded.state;
        },
        append: (unhashed): Promise<readonly LedgerEvent[]> => {
          if (!active) {
            return Promise.reject(
              new LedgerError(
                "INVALID_TRANSITION",
                "The ledger transaction is no longer active",
              ),
            );
          }
          if (poisoned) {
            return Promise.reject(
              new LedgerError(
                "INVALID_TRANSITION",
                "The ledger transaction is unusable after an append failure",
              ),
            );
          }
          if (inFlight !== undefined) {
            return Promise.reject(
              new LedgerError(
                "INVALID_TRANSITION",
                "Concurrent appends in one ledger transaction are not allowed",
              ),
            );
          }
          const work = (async (): Promise<readonly LedgerEvent[]> => {
            if (unhashed.length === 0) return [];
            const hashed: LedgerEvent[] = [];
            let previousHash = loaded.state.headHash;
            for (const event of unhashed) {
              const next = hashEvent(event, previousHash);
              hashed.push(next);
              previousHash = next.hash;
            }
            const candidateEvents = [...loaded.events, ...hashed];
            const candidateState = replayEvents(candidateEvents);
            await this.#writeAppendIntent({
              schemaVersion: 1,
              checkpoint: checkpointFor(loaded.state),
              events: hashed,
            });
            await this.#faultInjector?.("after_append_intent");
            await this.#appendHashed(hashed);
            await this.#writeCheckpoint(checkpointFor(candidateState), true);
            await this.#clearAppendIntent();
            await this.#refreshSnapshot(candidateState);
            loaded.events = candidateEvents;
            loaded.state = candidateState;
            return hashed;
          })();
          const tracked = work.then(
            (events) => {
              if (inFlight === tracked) inFlight = undefined;
              return events;
            },
            (error: unknown) => {
              poisoned = true;
              poisonError = error;
              if (inFlight === tracked) inFlight = undefined;
              throw error;
            },
          );
          inFlight = tracked;
          return tracked;
        },
      };
      try {
        let result!: T;
        let operationError: unknown;
        let operationFailed = false;
        try {
          result = await operation(transaction);
        } catch (error) {
          operationFailed = true;
          operationError = error;
        }
        active = false;
        const admitted = inFlight;
        let appendError: unknown;
        if (admitted !== undefined) {
          try {
            await admitted;
          } catch (error) {
            appendError = error;
          }
        }
        if (operationFailed) throw operationError;
        if (appendError !== undefined) throw appendError;
        if (poisoned) throw poisonError;
        return result;
      } finally {
        active = false;
      }
    } finally {
      await releaseStoreLock(lock);
    }
  }

  public async read(): Promise<LedgerState> {
    const snapshot = await this.#captureInspectionSnapshot();
    const logExists = snapshot.log !== undefined;
    const checkpointExists = snapshot.checkpoint !== undefined;
    if (!logExists && !checkpointExists) {
      if (
        snapshot.appendIntent !== undefined ||
        snapshot.recoveryIntent !== undefined
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "Ledger data files are missing while a durable intent survives",
          { line: 1 },
        );
      }
      return replayEvents([]);
    }
    if (snapshot.recoveryIntent !== undefined) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "A durable storage recovery is incomplete",
        { line: 1 },
      );
    }
    if (!logExists || !checkpointExists) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The ledger log and trusted checkpoint must both exist",
        { line: 1 },
      );
    }
    const checkpoint = this.#parseCheckpoint(snapshot.checkpoint);
    const buffer = snapshot.log;
    const cachedSnapshot =
      snapshot.appendIntent === undefined
        ? decodeOptionalSnapshot(snapshot.snapshot, this.#snapshotIntegrityKey)
        : undefined;
    const parsed = parseCompleteLines(
      buffer,
      checkpoint.sequence,
      cachedSnapshot,
    );
    this.#validateCheckpoint(parsed, checkpoint);
    if (snapshot.appendIntent !== undefined) {
      const intent = this.#parseAppendIntent(snapshot.appendIntent);
      const baseEvents = parsed.events.slice(0, intent.checkpoint.sequence);
      const baseState = replayEvents(baseEvents);
      if (
        baseState.eventCount !== intent.checkpoint.sequence ||
        baseState.headHash !== intent.checkpoint.headHash
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "The append intent is not anchored to the trusted log prefix",
          { line: Math.max(1, intent.checkpoint.sequence) },
        );
      }
      const intendedState = replayEvents([...baseEvents, ...intent.events]);
      const target = checkpointFor(intendedState);
      if (
        checkpoint.sequence === target.sequence &&
        checkpoint.headHash === target.headHash
      ) {
        if (
          parsed.events.length !== target.sequence ||
          parsed.partial.length > 0
        ) {
          throw new LedgerError(
            "INTEGRITY_ERROR",
            "The committed append has bytes beyond its durable intent target",
            { line: target.sequence + 1 },
          );
        }
        return replayEvents(parsed.events.slice(0, checkpoint.sequence));
      }
      if (
        checkpoint.sequence !== intent.checkpoint.sequence ||
        checkpoint.headHash !== intent.checkpoint.headHash ||
        parsed.checkpointByteLength < 0
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "The append intent does not match the trusted checkpoint",
          { line: Math.max(1, checkpoint.sequence) },
        );
      }
      const presentSuffix = buffer.subarray(parsed.checkpointByteLength);
      const expectedSuffix = Buffer.from(
        intent.events.map((event) => `${JSON.stringify(event)}\n`).join(""),
        "utf8",
      );
      if (
        presentSuffix.length > expectedSuffix.length ||
        !expectedSuffix.subarray(0, presentSuffix.length).equals(presentSuffix)
      ) {
        throw new LedgerError(
          "INTEGRITY_ERROR",
          "The log suffix does not match its durable append intent",
          {
            line: firstDivergentSuffixLine(
              presentSuffix,
              expectedSuffix,
              checkpoint.sequence,
            ),
          },
        );
      }
      return baseState;
    }
    if (parsed.partial.length > 0) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        `Line ${parsed.events.length + 1} is not newline-terminated`,
        { line: parsed.events.length + 1 },
      );
    }
    if (parsed.state.eventCount > checkpoint.sequence) {
      throw new LedgerError(
        "INTEGRITY_ERROR",
        "The log has an unframed suffix beyond the trusted checkpoint",
        { line: checkpoint.sequence + 1 },
      );
    }
    return parsed.state;
  }

  public async verify(): Promise<VerificationResult> {
    try {
      const snapshot = await this.#captureInspectionSnapshot();
      const logExists = snapshot.log !== undefined;
      const checkpointExists = snapshot.checkpoint !== undefined;
      if (!logExists && !checkpointExists) {
        if (
          snapshot.appendIntent !== undefined ||
          snapshot.recoveryIntent !== undefined
        ) {
          return {
            ok: false,
            line: 1,
            message:
              "Ledger data files are missing while a durable intent survives",
          };
        }
        return {
          ok: true,
          lineCount: 0,
          headHash: GENESIS_HASH,
          checkpointLag: 0,
        };
      }
      if (!logExists) {
        return { ok: false, line: 1, message: "The event log is missing" };
      }
      const buffer = snapshot.log;
      if (!checkpointExists) {
        return {
          ok: false,
          line: 1,
          message:
            buffer.length === 0
              ? "The genesis checkpoint is missing"
              : "A nonempty event log has no trusted head checkpoint",
        };
      }
      const checkpoint = this.#parseCheckpoint(snapshot.checkpoint);
      const parsed = parseCompleteLines(buffer, checkpoint.sequence);
      this.#validateCheckpoint(parsed, checkpoint);
      if (snapshot.recoveryIntent !== undefined) {
        const intent = this.#parseRecoveryIntent(snapshot.recoveryIntent);
        const prefix = parsed.events.slice(0, intent.checkpoint.sequence);
        const prefixState = replayEvents(prefix);
        if (
          prefixState.eventCount !== intent.checkpoint.sequence ||
          prefixState.headHash !== intent.checkpoint.headHash ||
          intent.recovery.type !== "storage_recovered"
        ) {
          throw new LedgerError(
            "INTEGRITY_ERROR",
            "The recovery intent is not anchored to the trusted log prefix",
            { line: Math.max(1, intent.checkpoint.sequence) },
          );
        }
        replayEvents([...prefix, intent.recovery]);
        if (checkpoint.sequence === intent.recovery.sequence) {
          const committed = parsed.events[checkpoint.sequence - 1];
          if (committed?.hash !== intent.recovery.hash) {
            throw new LedgerError(
              "INTEGRITY_ERROR",
              "The recovery checkpoint does not match its durable intent",
              { line: checkpoint.sequence },
            );
          }
          if (
            parsed.events.length !== checkpoint.sequence ||
            parsed.partial.length > 0
          ) {
            throw new LedgerError(
              "INTEGRITY_ERROR",
              "The committed recovery has bytes beyond its durable intent target",
              { line: checkpoint.sequence + 1 },
            );
          }
        } else {
          if (
            checkpoint.sequence !== intent.checkpoint.sequence ||
            checkpoint.headHash !== intent.checkpoint.headHash ||
            parsed.checkpointByteLength < 0
          ) {
            throw new LedgerError(
              "INTEGRITY_ERROR",
              "The recovery intent does not match the trusted checkpoint",
              { line: Math.max(1, checkpoint.sequence) },
            );
          }
          const presentSuffix = buffer.subarray(parsed.checkpointByteLength);
          const discardedMatches =
            presentSuffix.length === intent.recovery.payload.discardedBytes &&
            createHash("sha256").update(presentSuffix).digest("hex") ===
              intent.recovery.payload.discardedDigest;
          const expectedRecovery = Buffer.from(
            `${JSON.stringify(intent.recovery)}\n`,
            "utf8",
          );
          const recoveryPrefixMatches =
            presentSuffix.length <= expectedRecovery.length &&
            expectedRecovery
              .subarray(0, presentSuffix.length)
              .equals(presentSuffix);
          if (!discardedMatches && !recoveryPrefixMatches) {
            throw new LedgerError(
              "INTEGRITY_ERROR",
              "The log suffix changed after its durable recovery intent was written",
              { line: checkpoint.sequence + 1 },
            );
          }
        }
        return {
          ok: false,
          line: 1,
          message: "A durable storage recovery is incomplete",
        };
      }
      if (snapshot.appendIntent !== undefined) {
        const intent = this.#parseAppendIntent(snapshot.appendIntent);
        const baseEvents = parsed.events.slice(0, intent.checkpoint.sequence);
        const baseState = replayEvents(baseEvents);
        if (
          baseState.eventCount !== intent.checkpoint.sequence ||
          baseState.headHash !== intent.checkpoint.headHash
        ) {
          throw new LedgerError(
            "INTEGRITY_ERROR",
            "The append intent is not anchored to the trusted log prefix",
            { line: Math.max(1, intent.checkpoint.sequence) },
          );
        }
        const intendedState = replayEvents([...baseEvents, ...intent.events]);
        const target = checkpointFor(intendedState);
        if (
          checkpoint.sequence === target.sequence &&
          checkpoint.headHash === target.headHash
        ) {
          if (
            parsed.events.length !== target.sequence ||
            parsed.partial.length > 0
          ) {
            throw new LedgerError(
              "INTEGRITY_ERROR",
              "The committed append has bytes beyond its durable intent target",
              { line: target.sequence + 1 },
            );
          }
        } else {
          if (
            checkpoint.sequence !== intent.checkpoint.sequence ||
            checkpoint.headHash !== intent.checkpoint.headHash ||
            parsed.checkpointByteLength < 0
          ) {
            throw new LedgerError(
              "INTEGRITY_ERROR",
              "The append intent does not match the trusted checkpoint",
              { line: Math.max(1, checkpoint.sequence) },
            );
          }
          const presentSuffix = buffer.subarray(parsed.checkpointByteLength);
          const expectedSuffix = Buffer.from(
            intent.events.map((event) => `${JSON.stringify(event)}\n`).join(""),
            "utf8",
          );
          if (
            presentSuffix.length > expectedSuffix.length ||
            !expectedSuffix
              .subarray(0, presentSuffix.length)
              .equals(presentSuffix)
          ) {
            throw new LedgerError(
              "INTEGRITY_ERROR",
              "The log suffix does not match its durable append intent",
              {
                line: firstDivergentSuffixLine(
                  presentSuffix,
                  expectedSuffix,
                  checkpoint.sequence,
                ),
              },
            );
          }
        }
        return {
          ok: false,
          line: 1,
          message: "A durable append is incomplete",
        };
      }
      if (parsed.state.eventCount > checkpoint.sequence) {
        return {
          ok: false,
          line: checkpoint.sequence + 1,
          message:
            "The log has an unframed suffix beyond the trusted checkpoint",
        };
      }
      if (parsed.partial.length > 0) {
        return {
          ok: false,
          line: parsed.events.length + 1,
          message: `Line ${parsed.events.length + 1} is not newline-terminated`,
        };
      }
      return {
        ok: true,
        lineCount: parsed.state.eventCount,
        headHash: parsed.state.headHash,
        checkpointLag: parsed.state.eventCount - checkpoint.sequence,
      };
    } catch (error) {
      if (
        error instanceof LedgerError &&
        (error.code === "INTEGRITY_ERROR" ||
          error.code === "INVALID_TRANSITION")
      ) {
        return {
          ok: false,
          line:
            typeof error.context["line"] === "number"
              ? error.context["line"]
              : 1,
          message: error.message,
        };
      }
      throw error;
    }
  }
}
