import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
    cleanup.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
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
      retryMs: 2,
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

  it("times out while another live owner holds the lock", async () => {
    const directory = await tempDirectory();
    const first = await acquireFileLock({ directory });
    await expect(
      acquireFileLock({ directory, timeoutMs: 20, retryMs: 2 }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "LOCK_TIMEOUT",
    });
    await first.release();
  });

  it(
    "fails closed on a stale lock instead of attempting automatic recovery",
    async () => {
      const directory = await tempDirectory();
      await writeFile(
        join(directory, ".ledger.lock"),
        JSON.stringify({
          pid: 424_242,
          token: "dead-owner",
          acquiredAtMs: Date.now(),
        }),
      );

      await expect(
        acquireFileLock({ directory }),
      ).rejects.toMatchObject<Partial<LedgerError>>({
        code: "LOCK_STALE",
      });
    },
  );

  it("fails closed when lock metadata is malformed", async () => {
    const directory = await tempDirectory();
    await writeFile(join(directory, ".ledger.lock"), "{not-json");

    await expect(
      acquireFileLock({ directory }),
    ).rejects.toMatchObject<Partial<LedgerError>>({
      code: "LOCK_CORRUPT",
    });
  });

  it("does not release a lock whose token has changed", async () => {
    const directory = await tempDirectory();
    const lock = await acquireFileLock({ directory });
    const path = join(directory, ".ledger.lock");
    const owner = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(path, JSON.stringify({ ...owner, token: "successor" }));

    await expect(lock.release()).rejects.toMatchObject<
      Partial<LedgerError>
    >({
      code: "LOCK_CORRUPT",
    });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      token: "successor",
    });
  });

  it("allows repeated release calls", async () => {
    const directory = await tempDirectory();
    const lock = await acquireFileLock({ directory });
    await lock.release();
    await lock.release();
  });
});
