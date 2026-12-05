import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LedgerError } from "../src/domain/errors.js";
import { acquireFileLock } from "../src/store/file-lock.js";

const cleanup: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-lock-${process.pid}-${crypto.randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  cleanup.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    cleanup.splice(0).map(async (directory) => {
      await rm(directory, { recursive: true, force: true });
    }),
  );
});

describe("acquireFileLock", () => {
  it("serializes contenders until the current owner releases", async () => {
    const directory = await tempDirectory();
    const first = await acquireFileLock({ directory });
    let secondEntered = false;
    const secondPromise = acquireFileLock({
      directory,
      timeoutMs: 1_000,
      retryMinMs: 2,
      retryMaxMs: 4,
    }).then((lock) => {
      secondEntered = true;
      return lock;
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(secondEntered).toBe(false);
    await first.release();
    const second = await secondPromise;
    expect(secondEntered).toBe(true);
    await second.release();
  });

  it("times out instead of entering an active critical section", async () => {
    const directory = await tempDirectory();
    const first = await acquireFileLock({ directory });

    await expect(
      acquireFileLock({
        directory,
        timeoutMs: 20,
        retryMinMs: 2,
        retryMaxMs: 3,
      }),
    ).rejects.toMatchObject<Partial<LedgerError>>({ code: "LOCK_TIMEOUT" });
    await first.release();
  });

  it("ignores staging debris left before lock publication", async () => {
    const directory = await tempDirectory();
    const staging = join(directory, ".ledger.lock.stage-abandoned");
    await writeFile(
      staging,
      JSON.stringify({ pid: 999_999, token: "abandoned", acquiredAtMs: 0 }),
    );

    const lock = await acquireFileLock({ directory });
    expect(lock.token).not.toBe("abandoned");
    await lock.release();
  });

  it("reclaims a stale lock only after proving its owner is absent", async () => {
    const directory = await tempDirectory();
    const canonical = join(directory, ".ledger.lock");
    await writeFile(
      canonical,
      JSON.stringify({
        pid: 424_242,
        token: "dead-owner",
        acquiredAtMs: 1_000,
      }),
    );

    const lock = await acquireFileLock({
      directory,
      now: () => 10_000,
      staleMs: 1_000,
      isProcessAlive: () => false,
    });
    expect(lock.token).not.toBe("dead-owner");
    await lock.release();
  });

  it("serializes two contenders racing to reap the same stale owner", async () => {
    const directory = await tempDirectory();
    const canonical = join(directory, ".ledger.lock");
    await writeFile(
      canonical,
      JSON.stringify({
        pid: 424_242,
        token: "dead-owner",
        acquiredAtMs: 1_000,
      }),
    );
    const options = {
      directory,
      now: () => 10_000,
      staleMs: 1_000,
      timeoutMs: 1_000,
      retryMinMs: 1,
      retryMaxMs: 2,
      isProcessAlive: (pid: number) => pid !== 424_242,
    };
    const firstPromise = acquireFileLock(options).then((lock) => ({
      contender: "first" as const,
      lock,
    }));
    const secondPromise = acquireFileLock(options).then((lock) => ({
      contender: "second" as const,
      lock,
    }));
    const winner = await Promise.race([firstPromise, secondPromise]);
    let secondEntered = false;
    const remaining = (
      winner.contender === "first" ? secondPromise : firstPromise
    ).then(({ lock }) => {
      secondEntered = true;
      return lock;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondEntered).toBe(false);
    await winner.lock.release();
    await (await remaining).release();
  });

  it("fails closed when canonical owner metadata is malformed", async () => {
    const directory = await tempDirectory();
    const canonical = join(directory, ".ledger.lock");
    await writeFile(canonical, "{not-json");

    await expect(
      acquireFileLock({ directory, timeoutMs: 1_000 }),
    ).rejects.toMatchObject<Partial<LedgerError>>({ code: "LOCK_CORRUPT" });
  });

  it("never publishes over an existing empty canonical lock", async () => {
    const directory = await tempDirectory();
    await writeFile(join(directory, ".ledger.lock"), "");

    await expect(
      acquireFileLock({ directory, timeoutMs: 1_000 }),
    ).rejects.toMatchObject<Partial<LedgerError>>({ code: "LOCK_CORRUPT" });
  });

  it("keeps a published lock usable when staging cleanup is transiently denied", async () => {
    const directory = await tempDirectory();
    const lock = await acquireFileLock({
      directory,
      stagingCleanup: async () => {
        const error = new Error("sharing violation") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      },
    });
    await lock.release();

    const successor = await acquireFileLock({ directory, timeoutMs: 1_000 });
    await successor.release();
  });

  it("does not release a successor whose token replaced its ownership", async () => {
    const directory = await tempDirectory();
    const lock = await acquireFileLock({ directory });
    const ownerPath = join(directory, ".ledger.lock");
    const owner = JSON.parse(await readFile(ownerPath, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(
      ownerPath,
      JSON.stringify({ ...owner, token: "successor" }),
    );

    await expect(lock.release()).rejects.toMatchObject<Partial<LedgerError>>({
      code: "LOCK_CORRUPT",
    });
    expect(JSON.parse(await readFile(ownerPath, "utf8"))).toMatchObject({
      token: "successor",
    });
  });

  it("recovers when a token-specific reaper marker is abandoned", async () => {
    const directory = await tempDirectory();
    const canonical = join(directory, ".ledger.lock");
    await writeFile(
      canonical,
      JSON.stringify({
        pid: 424_242,
        token: "dead-owner",
        acquiredAtMs: 1_000,
      }),
    );
    await writeFile(
      join(directory, ".ledger.lock.reap-dead-owner-root"),
      JSON.stringify({
        pid: 424_243,
        token: "dead-reaper",
        acquiredAtMs: 1_000,
      }),
    );
    await writeFile(
      join(directory, ".ledger.lock.reap-stage-dead-owner-crashed"),
      "",
    );
    const recovered = await acquireFileLock({
      directory,
      now: () => 10_000,
      staleMs: 1_000,
      timeoutMs: 2_000,
      retryMinMs: 1,
      retryMaxMs: 2,
      isProcessAlive: () => false,
    });
    await recovered.release();
  });

  it("retries transient sharing violations while moving a stale lock", async () => {
    const directory = await tempDirectory();
    await writeFile(
      join(directory, ".ledger.lock"),
      JSON.stringify({
        pid: 424_242,
        token: "dead-owner",
        acquiredAtMs: 1_000,
      }),
    );
    let renameAttempts = 0;
    const lock = await acquireFileLock({
      directory,
      now: () => 10_000,
      staleMs: 1_000,
      isProcessAlive: (pid) => pid !== 424_242,
      staleRename: async (source, target) => {
        renameAttempts += 1;
        if (renameAttempts <= 2) {
          const error = new Error("sharing violation") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        }
        await rename(source, target);
      },
    });
    expect(renameAttempts).toBe(3);
    await lock.release();
  });

  it("relinquishes an aborted reaper generation for the next acquisition", async () => {
    const directory = await tempDirectory();
    await writeFile(
      join(directory, ".ledger.lock"),
      JSON.stringify({
        pid: 424_242,
        token: "dead-owner",
        acquiredAtMs: 1_000,
      }),
    );
    const options = {
      directory,
      now: () => 10_000,
      staleMs: 1_000,
      isProcessAlive: (pid: number) => pid !== 424_242,
    };
    await expect(
      acquireFileLock({
        ...options,
        staleRename: async () => {
          const error = new Error(
            "fatal rename error",
          ) as NodeJS.ErrnoException;
          error.code = "EIO";
          throw error;
        },
      }),
    ).rejects.toMatchObject({ code: "EIO" });

    const recovered = await acquireFileLock(options);
    await recovered.release();
  });

  it("relinquishes when owner revalidation fails after claiming a reaper generation", async () => {
    const directory = await tempDirectory();
    await writeFile(
      join(directory, ".ledger.lock"),
      JSON.stringify({
        pid: 424_242,
        token: "dead-owner",
        acquiredAtMs: 1_000,
      }),
    );
    const options = {
      directory,
      now: () => 10_000,
      staleMs: 1_000,
      isProcessAlive: (pid: number) => pid !== 424_242,
    };
    await expect(
      acquireFileLock({
        ...options,
        afterReaperPublish: async () => {
          const error = new Error("owner read busy") as NodeJS.ErrnoException;
          error.code = "EBUSY";
          throw error;
        },
      }),
    ).rejects.toMatchObject({ code: "EBUSY" });
    const recovered = await acquireFileLock(options);
    await recovered.release();
  });

  it("never re-enters a relinquished reaper generation on an outer retry", async () => {
    const directory = await tempDirectory();
    await writeFile(
      join(directory, ".ledger.lock"),
      JSON.stringify({
        pid: 424_242,
        token: "dead-owner",
        acquiredAtMs: 1_000,
      }),
    );
    let livenessChecks = 0;
    const lock = await acquireFileLock({
      directory,
      now: () => 10_000,
      staleMs: 1_000,
      retryMinMs: 0,
      retryMaxMs: 0,
      isProcessAlive: (pid) => {
        if (pid !== 424_242) return true;
        livenessChecks += 1;
        return livenessChecks === 2 ? true : false;
      },
    });

    const internalFiles = await readdir(directory);
    expect(
      internalFiles.some((name) =>
        name.startsWith(".ledger.lock.reap-dead-owner-after-"),
      ),
    ).toBe(true);
    await lock.release();
  });

  it("retires its canonical owner when post-publication verification fails", async () => {
    const directory = await tempDirectory();
    await expect(
      acquireFileLock({
        directory,
        afterCanonicalPublish: async () => {
          const error = new Error("owner read busy") as NodeJS.ErrnoException;
          error.code = "EBUSY";
          throw error;
        },
      }),
    ).rejects.toMatchObject({ code: "EBUSY" });
    const recovered = await acquireFileLock({ directory, timeoutMs: 1_000 });
    await recovered.release();
  });

  it("does not delete a successor after post-publication ownership changes", async () => {
    const directory = await tempDirectory();
    let successor: Awaited<ReturnType<typeof acquireFileLock>> | undefined;
    await expect(
      acquireFileLock({
        directory,
        afterCanonicalPublish: async () => {
          await unlink(join(directory, ".ledger.lock"));
          successor = await acquireFileLock({ directory });
        },
      }),
    ).rejects.toMatchObject({ code: "LOCK_CORRUPT" });
    if (successor === undefined) throw new Error("successor was not acquired");

    await expect(
      acquireFileLock({ directory, timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    await successor.release();
  });

  it("retries a transient owner read while releasing", async () => {
    const directory = await tempDirectory();
    let failRead = false;
    const lock = await acquireFileLock({
      directory,
      ownerReadFault: () => {
        if (!failRead) return;
        failRead = false;
        const error = new Error("sharing violation") as NodeJS.ErrnoException;
        error.code = "EBUSY";
        throw error;
      },
    });
    failRead = true;
    await lock.release();

    const recovered = await acquireFileLock({ directory, timeoutMs: 1_000 });
    await recovered.release();
  });

  it("shares one in-flight release across concurrent callers", async () => {
    const directory = await tempDirectory();
    const lock = await acquireFileLock({ directory });

    const first = lock.release();
    const second = lock.release();
    expect(second).toBe(first);
    await Promise.all([first, second]);

    const recovered = await acquireFileLock({ directory, timeoutMs: 1_000 });
    await recovered.release();
  });

  it("surfaces publication denial when no canonical contender exists", async () => {
    const directory = await tempDirectory();
    await expect(
      acquireFileLock({
        directory,
        publishLink: async () => {
          const error = new Error(
            "publication denied",
          ) as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        },
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: "EPERM" });
  });

  it("does not begin another acquisition attempt after its timeout", async () => {
    const directory = await tempDirectory();
    const held = await acquireFileLock({ directory });
    const contender = acquireFileLock({
      directory,
      timeoutMs: 10,
      retryMinMs: 50,
      retryMaxMs: 50,
    });
    const outcome = contender.then(
      () => undefined,
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    await held.release();

    await expect(outcome).resolves.toMatchObject({ code: "LOCK_TIMEOUT" });
  });

  it("can retry release after a transient release failure", async () => {
    const directory = await tempDirectory();
    let failOwnerReads = false;
    const lock = await acquireFileLock({
      directory,
      ownerReadFault: () => {
        if (!failOwnerReads) return;
        const error = new Error("owner read busy") as NodeJS.ErrnoException;
        error.code = "EBUSY";
        throw error;
      },
    });
    failOwnerReads = true;
    await expect(lock.release()).rejects.toMatchObject({ code: "EBUSY" });
    failOwnerReads = false;

    await expect(lock.release()).resolves.toBeUndefined();
    const successor = await acquireFileLock({ directory, timeoutMs: 1_000 });
    await successor.release();
  });

  it("does not return a lock after post-publication work exceeds the deadline", async () => {
    const directory = await tempDirectory();
    await expect(
      acquireFileLock({
        directory,
        timeoutMs: 10,
        afterCanonicalPublish: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
        },
      }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });

    const successor = await acquireFileLock({ directory, timeoutMs: 1_000 });
    await successor.release();
  });

  it("does not await advisory staging cleanup on the acquisition path", async () => {
    const directory = await tempDirectory();
    let finishCleanup: (() => void) | undefined;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const acquisition = acquireFileLock({
      directory,
      timeoutMs: 2_000,
      stagingCleanup: async () => cleanup,
    });
    const winner = await Promise.race([
      acquisition.then(() => "acquired" as const),
      new Promise<"delayed">((resolve) =>
        setTimeout(() => resolve("delayed"), 500),
      ),
    ]);
    finishCleanup?.();
    const lock = await acquisition;

    expect(winner).toBe("acquired");
    await lock.release();
  });

  it("rejects non-finite timing options before waiting on a lock", async () => {
    const directory = await tempDirectory();
    const held = await acquireFileLock({ directory });
    await expect(
      acquireFileLock({ directory, timeoutMs: Number.NaN }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await held.release();
  });

  it("finishes retiring its publication after deadline cleanup contention", async () => {
    const directory = await tempDirectory();
    let faultUntil = 0;
    await expect(
      acquireFileLock({
        directory,
        timeoutMs: 100,
        afterCanonicalPublish: async () => {
          faultUntil = performance.now() + 1_100;
          await new Promise((resolve) => setTimeout(resolve, 150));
        },
        ownerReadFault: () => {
          if (performance.now() >= faultUntil) return;
          const error = new Error("owner read busy") as NodeJS.ErrnoException;
          error.code = "EBUSY";
          throw error;
        },
      }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });

    const successor = await acquireFileLock({ directory, timeoutMs: 1_000 });
    await successor.release();
  });
});
