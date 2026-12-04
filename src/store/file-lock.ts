import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { z } from "zod";

import { LedgerError } from "../domain/errors.js";

const ownerSchema = z
  .object({
    pid: z.number().int().positive(),
    token: z.string().regex(/^[A-Za-z0-9_-]+$/u),
    acquiredAtMs: z.number().int().nonnegative(),
  })
  .strict();

type LockOwner = z.infer<typeof ownerSchema>;

export interface FileLockOptions {
  readonly directory: string;
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly retryMinMs?: number;
  readonly retryMaxMs?: number;
  readonly now?: () => number;
  readonly pid?: number;
  readonly isProcessAlive?: (pid: number) => boolean | undefined;
  /** @internal Test hook for deterministic contention scheduling. */
  readonly contentionWait?: (suggestedDelayMs: number) => Promise<void>;
  /** @internal Test hook for staging cleanup faults. */
  readonly stagingCleanup?: (path: string) => Promise<void>;
}

export interface FileLock {
  readonly token: string;
  release(): Promise<void>;
}

function defaultIsProcessAlive(pid: number): boolean | undefined {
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

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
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

async function writeOwner(staging: string, owner: LockOwner): Promise<void> {
  const ownerHandle = await open(staging, "wx", 0o600);
  try {
    await ownerHandle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
    await ownerHandle.sync();
  } finally {
    await ownerHandle.close();
  }
}

async function readOwner(canonical: string): Promise<LockOwner> {
  let raw: string;
  try {
    raw = await readFile(canonical, "utf8");
  } catch (error) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "The canonical lock has unreadable owner metadata",
      { canonical },
      { cause: error },
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "The canonical lock owner metadata is not valid JSON",
      { canonical },
      { cause: error },
    );
  }
  const parsed = ownerSchema.safeParse(json);
  if (!parsed.success) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "The canonical lock owner metadata has an invalid schema",
      { canonical, issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

async function readContendedOwner(
  canonical: string,
): Promise<LockOwner | undefined> {
  try {
    return await readOwner(canonical);
  } catch (error) {
    if (
      !(error instanceof LedgerError) ||
      (error.cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT"
    ) {
      throw error;
    }
    // A valid lock is published with owner metadata already present. Give a
    // concurrently releasing owner one turn to finish its atomic rename;
    // persistent ownerless canonical directories remain corruption.
    await delay(1);
    if (!(await pathExists(canonical))) return undefined;
    return readOwner(canonical);
  }
}

function randomDelay(minimum: number, maximum: number): number {
  return minimum + Math.floor(Math.random() * (maximum - minimum + 1));
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function tryReap(
  directory: string,
  canonical: string,
  observed: LockOwner,
  reaperOwner: LockOwner,
  now: () => number,
  staleMs: number,
  isProcessAlive: (pid: number) => boolean | undefined,
): Promise<boolean> {
  if (now() - observed.acquiredAtMs < staleMs) return false;
  const alive = isProcessAlive(observed.pid);
  if (alive !== false) return false;

  const reaper = join(directory, `.ledger.lock.reap-${observed.token}`);
  try {
    await writeOwner(reaper, reaperOwner);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const abandoned = await readOwner(reaper);
    if (
      now() - abandoned.acquiredAtMs < staleMs ||
      isProcessAlive(abandoned.pid) !== false
    ) {
      return false;
    }
    const claimDirectory = join(
      directory,
      `.ledger.lock.reap-claim-${observed.token}-${abandoned.token}`,
    );
    try {
      await mkdir(claimDirectory);
    } catch (claimError) {
      if ((claimError as NodeJS.ErrnoException).code === "EEXIST") {
        try {
          await rmdir(claimDirectory);
        } catch (cleanupError) {
          const cleanupCode = (cleanupError as NodeJS.ErrnoException).code;
          if (
            cleanupCode !== "ENOENT" &&
            cleanupCode !== "ENOTEMPTY" &&
            cleanupCode !== "EEXIST"
          ) {
            throw cleanupError;
          }
        }
        return false;
      }
      throw claimError;
    }
    const claimed = join(claimDirectory, "owner");
    try {
      await rename(reaper, claimed);
    } catch (claimError) {
      if ((claimError as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw claimError;
    }
    const moved = await readOwner(claimed);
    if (moved.token !== abandoned.token) {
      throw new LedgerError(
        "LOCK_CORRUPT",
        "Reaper ownership changed during stale recovery",
        { expectedToken: abandoned.token, actualToken: moved.token },
      );
    }
    return false;
  }

  try {
    const current = await readContendedOwner(canonical);
    if (current === undefined || current.token !== observed.token) return false;
    if (
      now() - current.acquiredAtMs < staleMs ||
      isProcessAlive(current.pid) !== false
    ) {
      return false;
    }
    const tombstone = join(
      directory,
      `.ledger.lock.tombstone-${current.token}-${randomUUID()}`,
    );
    try {
      await rename(canonical, tombstone);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const moved = await readOwner(tombstone);
    if (moved.token !== current.token) {
      throw new LedgerError(
        "LOCK_CORRUPT",
        "Lock ownership changed during stale recovery",
        { expectedToken: current.token, actualToken: moved.token },
      );
    }
    await unlink(tombstone);
    await syncDirectory(directory);
    return true;
  } finally {
    await unlink(reaper).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

export async function acquireFileLock(
  options: FileLockOptions,
): Promise<FileLock> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryMinMs = options.retryMinMs ?? 5;
  const retryMaxMs = options.retryMaxMs ?? 25;
  if (
    timeoutMs < 0 ||
    staleMs < 0 ||
    retryMinMs < 0 ||
    retryMaxMs < retryMinMs
  ) {
    throw new LedgerError(
      "VALIDATION_ERROR",
      "Invalid file-lock timing options",
    );
  }

  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const directory = options.directory;
  const canonical = join(directory, ".ledger.lock");
  const token = randomUUID();
  const staging = join(directory, `.ledger.lock.stage-${token}`);
  const owner: LockOwner = { pid, token, acquiredAtMs: now() };
  const startedAt = performance.now();

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeOwner(staging, owner);

  try {
    for (;;) {
      try {
        await link(staging, canonical);
        await (options.stagingCleanup ?? unlink)(staging).catch(
          () => undefined,
        );
        await syncDirectory(directory);
        const published = await readOwner(canonical);
        if (published.token !== token) {
          throw new LedgerError(
            "LOCK_CORRUPT",
            "Published lock ownership could not be verified",
            { expectedToken: token, actualToken: published.token },
          );
        }

        let released = false;
        return {
          token,
          async release(): Promise<void> {
            if (released) return;
            const tombstone = join(
              directory,
              `.ledger.lock.release-${token}-${randomUUID()}`,
            );
            const releaseDeadline = performance.now() + 1_000;
            for (;;) {
              const current = await readOwner(canonical);
              if (current.token !== token) {
                throw new LedgerError(
                  "LOCK_CORRUPT",
                  "Refusing to release a lock owned by another process",
                  { expectedToken: token, actualToken: current.token },
                );
              }
              try {
                await rename(canonical, tombstone);
                break;
              } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (
                  (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
                  performance.now() >= releaseDeadline
                ) {
                  throw error;
                }
                await delay(randomDelay(1, 5));
              }
            }
            await unlink(tombstone);
            await rm(staging, { force: true }).catch(() => undefined);
            await syncDirectory(directory);
            released = true;
          },
        };
      } catch (error) {
        if (error instanceof LedgerError) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        const contended =
          code === "EEXIST" ||
          code === "ENOTEMPTY" ||
          code === "EPERM" ||
          (await pathExists(canonical));
        if (!contended) throw error;
      }

      const observed = await readContendedOwner(canonical);
      if (observed === undefined) continue;
      if (
        await tryReap(
          directory,
          canonical,
          observed,
          owner,
          now,
          staleMs,
          isProcessAlive,
        )
      ) {
        continue;
      }
      if (performance.now() - startedAt >= timeoutMs) {
        throw new LedgerError(
          "LOCK_TIMEOUT",
          "Timed out waiting for the ledger lock",
          {
            directory,
            ownerPid: observed.pid,
          },
        );
      }
      await (options.contentionWait ?? delay)(
        randomDelay(retryMinMs, retryMaxMs),
      );
    }
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
}
