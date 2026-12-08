import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { z } from "zod";

import { LedgerError } from "../domain/errors.js";

const ownerSchema = z
  .object({
    pid: z.number().int().positive(),
    token: z.string().min(1),
    acquiredAtMs: z.number().int().nonnegative(),
  })
  .strict();

type LockOwner = z.infer<typeof ownerSchema>;

export interface FileLockOptions {
  readonly directory: string;
  readonly timeoutMs?: number;
  readonly retryMs?: number;
}

export interface FileLock {
  readonly token: string;
  release(): Promise<void>;
}

function isProcessAlive(pid: number): boolean | undefined {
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

async function readOwner(path: string): Promise<LockOwner> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "The ledger lock cannot be read",
      { path },
      { cause: error },
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "The ledger lock metadata is invalid JSON",
      { path },
      { cause: error },
    );
  }
  const parsed = ownerSchema.safeParse(value);
  if (!parsed.success) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "The ledger lock metadata is invalid",
      { path, issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function acquireFileLock(
  options: FileLockOptions,
): Promise<FileLock> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryMs = options.retryMs ?? 10;
  if (
    !Number.isFinite(timeoutMs) ||
    !Number.isFinite(retryMs) ||
    timeoutMs <= 0 ||
    retryMs < 1
  ) {
    throw new LedgerError(
      "VALIDATION_ERROR",
      "Invalid file-lock timing options",
    );
  }

  const directory = options.directory;
  const canonical = join(directory, ".ledger.lock");
  const token = randomUUID();
  const staging = join(directory, `.ledger.lock.stage-${token}`);
  const owner: LockOwner = {
    pid: process.pid,
    token,
    acquiredAtMs: Date.now(),
  };

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const handle = await open(staging, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  const deadline = performance.now() + timeoutMs;
  try {
    for (;;) {
      try {
        await link(staging, canonical);
        await unlink(staging).catch(() => undefined);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        let current: LockOwner;
        try {
          current = await readOwner(canonical);
        } catch (readError) {
          if (
            readError instanceof LedgerError &&
            (readError.cause as NodeJS.ErrnoException | undefined)?.code ===
              "ENOENT"
          ) {
            continue;
          }
          throw readError;
        }
        if (isProcessAlive(current.pid) === false) {
          throw new LedgerError(
            "LOCK_STALE",
            "The previous ledger lock owner is no longer running; remove .ledger.lock after confirming no process is writing",
            { directory, ownerPid: current.pid },
          );
        }
        if (performance.now() >= deadline) {
          throw new LedgerError(
            "LOCK_TIMEOUT",
            "Timed out waiting for the ledger lock",
            { directory, ownerPid: current.pid },
          );
        }
        await delay(Math.min(retryMs, Math.max(1, deadline - performance.now())));
      }
    }
  } catch (error) {
    await unlink(staging).catch(() => undefined);
    throw error;
  }

  let releasePromise: Promise<void> | undefined;
  return {
    token,
    release(): Promise<void> {
      if (releasePromise !== undefined) return releasePromise;
      const currentRelease = (async () => {
        const current = await readOwner(canonical);
        if (current.token !== token) {
          throw new LedgerError(
            "LOCK_CORRUPT",
            "Refusing to release a lock owned by another process",
            { expectedToken: token, actualToken: current.token },
          );
        }
        await unlink(canonical);
      })();
      releasePromise = currentRelease;
      void currentRelease.catch(() => {
        if (releasePromise === currentRelease) releasePromise = undefined;
      });
      return currentRelease;
    },
  };
}
