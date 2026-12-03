import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

describe("built package surface", () => {
  it("exports the supported ESM API and declaration entry point", async () => {
    const builtEntry = new URL("../dist/index.js", import.meta.url).href;
    const api = (await import(builtEntry)) as Record<string, unknown>;
    expect(Object.keys(api).sort()).toEqual(
      expect.arrayContaining([
        "FileLedgerStore",
        "LedgerError",
        "LookupSimulatedProvider",
        "NoLookupSimulatedProvider",
        "PaidCallLedger",
        "executePaidCall",
      ]),
    );
    expect(api).not.toHaveProperty("acquireFileLock");
    await expect(access(join("dist", "index.d.ts"))).resolves.toBeUndefined();
  });

  it("builds an executable ESM CLI entry", async () => {
    const cli = await readFile(join("dist", "cli.js"), "utf8");
    expect(cli.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
      bin?: Record<string, string>;
      exports?: Record<string, unknown>;
    };
    expect(packageJson.bin).toEqual({ "paid-call-ledger": "./dist/cli.js" });
    expect(packageJson.exports).toHaveProperty(".");
  });
});
