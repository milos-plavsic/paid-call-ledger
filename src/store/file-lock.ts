import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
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
  /** @internal Test hook for stale-lock rename faults. */
  readonly staleRename?: (source: string, target: string) => Promise<void>;
  /** @internal Test hook for failures after reaper generation publication. */
  readonly afterReaperPublish?: () => Promise<void>;
  /** @internal Test hook for failures after canonical lock publication. */
  readonly afterCanonicalPublish?: () => Promise<void>;
  /** @internal Test hook for transient owner-read faults. */
  readonly ownerReadFault?: () => void | Promise<void>;
  /** @internal Test hook for canonical hard-link publication faults. */
  readonly publishLink?: (source: string, target: string) => Promise<void>;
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
    try {
      return await readOwner(canonical);
    } catch (retryError) {
      if (
        retryError instanceof LedgerError &&
        (retryError.cause as NodeJS.ErrnoException | undefined)?.code ===
          "ENOENT"
      ) {
        return undefined;
      }
      throw retryError;
    }
  }
}

async function readOwnerWithRetry(
  path: string,
  ownerReadFault?: () => void | Promise<void>,
  deadline = performance.now() + 1_000,
): Promise<LockOwner> {
  for (;;) {
    try {
      await ownerReadFault?.();
      return await readOwner(path);
    } catch (error) {
      const underlying =
        error instanceof LedgerError && error.cause !== undefined
          ? error.cause
          : error;
      const code = (underlying as NodeJS.ErrnoException).code;
      if (
        (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
        performance.now() >= deadline
      ) {
        throw error;
      }
      await delay(
        Math.min(randomDelay(1, 5), Math.max(0, deadline - performance.now())),
      );
    }
  }
}

function randomDelay(minimum: number, maximum: number): number {
  return minimum + Math.floor(Math.random() * (maximum - minimum + 1));
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function publishReaperGeneration(
  directory: string,
  path: string,
  lockToken: string,
  owner: LockOwner,
): Promise<boolean> {
  const staging = join(
    directory,
    `.ledger.lock.reap-stage-${lockToken}-${owner.token}-${randomUUID()}`,
  );
  await writeOwner(staging, owner);
  try {
    try {
      await link(staging, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    // The immutable generation is already atomically visible. A directory
    // sync error must not strand that live generation without a yield path;
    // continuing is safe, and a crash may only lose this advisory generation.
    await syncDirectory(directory).catch(() => undefined);
    return true;
  } finally {
    await unlink(staging).catch(() => undefined);
  }
}

async function claimReaperGeneration(
  directory: string,
  lockToken: string,
  owner: LockOwner,
  now: () => number,
  staleMs: number,
  isProcessAlive: (pid: number) => boolean | undefined,
): Promise<boolean> {
  let generationPath = join(directory, `.ledger.lock.reap-${lockToken}-root`);
  for (let depth = 0; depth < 1_024; depth += 1) {
    if (
      await publishReaperGeneration(directory, generationPath, lockToken, owner)
    ) {
      return true;
    }
    const generation = await readOwner(generationPath);
    if (generation.token === owner.token) return true;
    const relinquishedPath = join(
      directory,
      `.ledger.lock.reap-${lockToken}-yield-${generation.token}`,
    );
    const relinquished = await pathExists(relinquishedPath);
    if (relinquished) {
      const yieldedOwner = await readOwner(relinquishedPath);
      if (yieldedOwner.token !== generation.token) {
        throw new LedgerError(
          "LOCK_CORRUPT",
          "A reaper relinquishment does not match its generation",
          {
            expectedToken: generation.token,
            actualToken: yieldedOwner.token,
          },
        );
      }
    } else if (
      now() - generation.acquiredAtMs < staleMs ||
      isProcessAlive(generation.pid) !== false
    ) {
      return false;
    }
    generationPath = join(
      directory,
      `.ledger.lock.reap-${lockToken}-after-${generation.token}`,
    );
  }
  throw new LedgerError(
    "LOCK_CORRUPT",
    "The stale-lock reaper generation chain is unreasonably deep",
    { lockToken },
  );
}

async function relinquishReaperGeneration(
  directory: string,
  lockToken: string,
  owner: LockOwner,
): Promise<void> {
  const relinquishedPath = join(
    directory,
    `.ledger.lock.reap-${lockToken}-yield-${owner.token}`,
  );
  await publishReaperGeneration(directory, relinquishedPath, lockToken, owner);
  const yieldedOwner = await readOwner(relinquishedPath);
  if (yieldedOwner.token !== owner.token) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "A reaper relinquishment conflicts with its generation",
      { expectedToken: owner.token, actualToken: yieldedOwner.token },
    );
  }
}

async function moveStaleCanonical(
  canonical: string,
  tombstone: string,
  expectedToken: string,
  staleRename: (source: string, target: string) => Promise<void>,
  acquisitionDeadline: number,
): Promise<boolean> {
  const deadline = Math.min(performance.now() + 1_000, acquisitionDeadline);
  for (;;) {
    try {
      await staleRename(canonical, tombstone);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return false;
      if (
        (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
        performance.now() >= deadline
      ) {
        throw error;
      }
      const current = await readContendedOwner(canonical);
      if (current === undefined || current.token !== expectedToken)
        return false;
      await delay(
        Math.min(randomDelay(1, 5), Math.max(0, deadline - performance.now())),
      );
    }
  }
}

async function moveOwnedCanonical(
  directory: string,
  canonical: string,
  token: string,
  operation: "release" | "failed-publication",
  retirement: {
    tombstone?: string;
    removed?: boolean;
    noOwnedCanonical?: boolean;
  },
  ownerReadFault?: () => void | Promise<void>,
): Promise<string | undefined> {
  const missingCanonical = (): undefined => {
    if (operation === "release") {
      throw new LedgerError(
        "LOCK_CORRUPT",
        "The canonical lock disappeared before its owner released it",
        { expectedToken: token },
      );
    }
    retirement.noOwnedCanonical = true;
    return undefined;
  };
  if (retirement.noOwnedCanonical === true) return undefined;
  if (retirement.removed === true) return retirement.tombstone;
  if (retirement.tombstone === undefined) {
    const tombstone = join(
      directory,
      `.ledger.lock.${operation}-${token}-${randomUUID()}`,
    );
    const deadline = performance.now() + 1_000;
    for (;;) {
      let current: LockOwner;
      try {
        current = await readOwnerWithRetry(canonical, ownerReadFault);
      } catch (error) {
        if (
          error instanceof LedgerError &&
          (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
        ) {
          return missingCanonical();
        }
        throw error;
      }
      if (current.token !== token) {
        if (operation === "failed-publication") {
          retirement.noOwnedCanonical = true;
          return undefined;
        }
        throw new LedgerError(
          "LOCK_CORRUPT",
          "Refusing to release a lock owned by another process",
          { expectedToken: token, actualToken: current.token },
        );
      }
      try {
        await rename(canonical, tombstone);
        retirement.tombstone = tombstone;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return missingCanonical();
        if (
          (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") ||
          performance.now() >= deadline
        ) {
          throw error;
        }
        await delay(randomDelay(1, 5));
      }
    }
  }
  const tombstone = retirement.tombstone;
  if (tombstone === undefined) return undefined;
  const moved = await readOwnerWithRetry(tombstone, ownerReadFault);
  if (moved.token !== token) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "Moved lock ownership does not match the expected owner",
      { expectedToken: token, actualToken: moved.token },
    );
  }
  return tombstone;
}

async function finishOwnedRetirement(
  directory: string,
  canonical: string,
  token: string,
  operation: "release" | "failed-publication",
  retirement: {
    tombstone?: string;
    removed?: boolean;
    noOwnedCanonical?: boolean;
  },
  ownerReadFault?: () => void | Promise<void>,
): Promise<void> {
  if (retirement.removed !== true) {
    const tombstone = await moveOwnedCanonical(
      directory,
      canonical,
      token,
      operation,
      retirement,
      ownerReadFault,
    );
    if (tombstone === undefined) return;
    await unlink(tombstone);
    retirement.removed = true;
  }
  await syncDirectory(directory);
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

async function tryReap(
  directory: string,
  canonical: string,
  observed: LockOwner,
  pid: number,
  now: () => number,
  staleMs: number,
  acquisitionDeadline: number,
  isProcessAlive: (pid: number) => boolean | undefined,
  staleRename: (source: string, target: string) => Promise<void>,
  afterReaperPublish?: () => Promise<void>,
  ownerReadFault?: () => void | Promise<void>,
): Promise<boolean> {
  if (now() - observed.acquiredAtMs < staleMs) return false;
  const alive = isProcessAlive(observed.pid);
  if (alive !== false) return false;
  const reaperOwner: LockOwner = {
    pid,
    token: randomUUID(),
    acquiredAtMs: now(),
  };
  if (
    !(await claimReaperGeneration(
      directory,
      observed.token,
      reaperOwner,
      now,
      staleMs,
      isProcessAlive,
    ))
  ) {
    return false;
  }

  let current: LockOwner | undefined;
  let tombstone: string | undefined;
  let movedCanonical: boolean;
  try {
    await afterReaperPublish?.();
    current = await readOwnerWithRetry(
      canonical,
      ownerReadFault,
      acquisitionDeadline,
    ).catch((error: unknown) => {
      if (
        error instanceof LedgerError &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
      ) {
        return undefined;
      }
      throw error;
    });
    if (current === undefined || current.token !== observed.token) {
      await relinquishReaperGeneration(directory, observed.token, reaperOwner);
      return false;
    }
    if (
      now() - current.acquiredAtMs < staleMs ||
      isProcessAlive(current.pid) !== false
    ) {
      await relinquishReaperGeneration(directory, observed.token, reaperOwner);
      return false;
    }
    tombstone = join(
      directory,
      `.ledger.lock.tombstone-${current.token}-${randomUUID()}`,
    );
    movedCanonical = await moveStaleCanonical(
      canonical,
      tombstone,
      current.token,
      staleRename,
      acquisitionDeadline,
    );
  } catch (error) {
    await relinquishReaperGeneration(directory, observed.token, reaperOwner);
    throw error;
  }
  if (!movedCanonical) {
    await relinquishReaperGeneration(directory, observed.token, reaperOwner);
    return false;
  }
  if (current === undefined || tombstone === undefined) {
    throw new LedgerError(
      "LOCK_CORRUPT",
      "Stale recovery moved a lock without retaining its owner identity",
    );
  }
  const moved = await readOwnerWithRetry(
    tombstone,
    ownerReadFault,
    acquisitionDeadline,
  );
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
}

export async function acquireFileLock(
  options: FileLockOptions,
): Promise<FileLock> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryMinMs = options.retryMinMs ?? 5;
  const retryMaxMs = options.retryMaxMs ?? 25;
  if (
    ![timeoutMs, staleMs, retryMinMs, retryMaxMs].every(Number.isFinite) ||
    timeoutMs <= 0 ||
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
  const acquisitionDeadline = startedAt + timeoutMs;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeOwner(staging, owner);

  try {
    for (;;) {
      if (performance.now() >= acquisitionDeadline) {
        throw new LedgerError(
          "LOCK_TIMEOUT",
          "Timed out waiting for the ledger lock",
          { directory },
        );
      }
      try {
        await (options.publishLink ?? link)(staging, canonical);
        try {
          await options.afterCanonicalPublish?.();
          if (performance.now() >= acquisitionDeadline) {
            throw new LedgerError(
              "LOCK_TIMEOUT",
              "Timed out while publishing the ledger lock",
              { directory },
            );
          }
          await syncDirectory(directory);
          let published: LockOwner;
          try {
            published = await readOwnerWithRetry(
              canonical,
              options.ownerReadFault,
              acquisitionDeadline,
            );
          } catch (error) {
            if (
              performance.now() >= acquisitionDeadline &&
              isRetryableSharingViolation(error)
            ) {
              throw new LedgerError(
                "LOCK_TIMEOUT",
                "Timed out while verifying the published ledger lock",
                { directory },
                { cause: error },
              );
            }
            throw error;
          }
          if (published.token !== token) {
            throw new LedgerError(
              "LOCK_CORRUPT",
              "Published lock ownership could not be verified",
              { expectedToken: token, actualToken: published.token },
            );
          }
          if (performance.now() >= acquisitionDeadline) {
            throw new LedgerError(
              "LOCK_TIMEOUT",
              "Timed out while publishing the ledger lock",
              { directory },
            );
          }
        } catch (publicationError) {
          const retirement = {};
          for (;;) {
            try {
              await finishOwnedRetirement(
                directory,
                canonical,
                token,
                "failed-publication",
                retirement,
                options.ownerReadFault,
              );
              break;
            } catch (cleanupError) {
              if (!isRetryableSharingViolation(cleanupError)) {
                throw cleanupError;
              }
              await delay(5);
            }
          }
          throw publicationError;
        }
        void Promise.resolve()
          .then(() => (options.stagingCleanup ?? unlink)(staging))
          .catch(() => undefined);

        let releasePromise: Promise<void> | undefined;
        const retirement = {};
        return {
          token,
          release(): Promise<void> {
            if (releasePromise !== undefined) return releasePromise;
            const currentRelease = (async () => {
              await finishOwnedRetirement(
                directory,
                canonical,
                token,
                "release",
                retirement,
                options.ownerReadFault,
              );
              await rm(staging, { force: true }).catch(() => undefined);
            })();
            releasePromise = currentRelease;
            void currentRelease.catch(() => {
              if (releasePromise === currentRelease) {
                releasePromise = undefined;
              }
            });
            return currentRelease;
          },
        };
      } catch (error) {
        if (error instanceof LedgerError) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        const contended =
          code === "EEXIST" ||
          code === "ENOTEMPTY" ||
          (await pathExists(canonical));
        if (!contended) throw error;
      }

      const observed = await readContendedOwner(canonical);
      if (observed === undefined) {
        if (performance.now() >= acquisitionDeadline) {
          throw new LedgerError(
            "LOCK_TIMEOUT",
            "Timed out while the contended ledger lock disappeared",
            { directory },
          );
        }
        await (options.contentionWait ?? delay)(
          Math.min(
            randomDelay(retryMinMs, retryMaxMs),
            Math.max(0, acquisitionDeadline - performance.now()),
          ),
        );
        continue;
      }
      if (
        await tryReap(
          directory,
          canonical,
          observed,
          pid,
          now,
          staleMs,
          acquisitionDeadline,
          isProcessAlive,
          options.staleRename ?? rename,
          options.afterReaperPublish,
          options.ownerReadFault,
        )
      ) {
        continue;
      }
      if (performance.now() >= acquisitionDeadline) {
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
        Math.min(
          randomDelay(retryMinMs, retryMaxMs),
          Math.max(0, acquisitionDeadline - performance.now()),
        ),
      );
    }
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
}
