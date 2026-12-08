import { afterEach, describe, expect, it } from "vitest";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PaidCallLedger } from "../src/ledger.js";
import { executePricedProviderCall } from "../src/priced-provider-adapter.js";
import { ModelPricingTable } from "../src/pricing.js";
import { FileLedgerStore } from "../src/store/file-store.js";

const cleanup: string[] = [];

async function createLedger() {
  const directory = join(
    tmpdir(),
    `paid-call-ledger-provider-${crypto.randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  cleanup.push(directory);
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory }),
  });
  await ledger.initialize({ ledgerId: "test-ledger", currency: "USD" });
  await ledger.configurePolicy({
    runCapMicros: 10_000,
    dayCapMicros: 10_000,
    reservationTtlMs: 60_000,
  });
  return ledger;
}

const pricing = () =>
  new ModelPricingTable([
    {
      providerId: "openai",
      model: "gpt-5.6",
      revision: "r1",
      currency: "USD",
      rates: {
        uncachedInput: [{ microsPerMillionTokens: 1_000_000 }],
        output: [{ microsPerMillionTokens: 2_000_000 }],
      },
    },
  ]);

const request = {
  ledger: undefined as never,
  modelProvider: {
    generateText: async () => ({
      text: "ok",
      model: "gpt-5.6",
      usage: { uncachedInputTokens: 3, outputTokens: 2 },
    }),
  },
  pricing: pricing(),
  pricingRevision: "r1",
  providerId: "openai",
  accountScope: "provider-account",
  currency: "USD",
  logicalKey: "conversation:1",
  runId: "run-1",
  request: { messages: [{ role: "user", content: "hello" }] },
  estimatedCostMicros: 10,
  policy: { mode: "latest" as const },
  timeoutMs: 100,
};

describe("priced provider adapter", () => {
  it("settles measured usage across the configured dimensions", async () => {
    const ledger = await createLedger();
    const result = await executePricedProviderCall({ ...request, ledger });

    expect(result.status).toBe("settled");
    expect(
      (await ledger.status()).attempts.get(result.attemptId),
    ).toMatchObject({ effectiveCostMicros: 7n });
  });

  it("keeps missing usage inconclusive", async () => {
    const ledger = await createLedger();
    const result = await executePricedProviderCall({
      ...request,
      ledger,
      logicalKey: "conversation:missing-usage",
      modelProvider: {
        generateText: async () => ({ text: "ok", model: "gpt-5.6" }),
      },
    });
    expect(result.status).toBe("inconclusive");
  });

  it("keeps an unknown usage dimension inconclusive", async () => {
    const ledger = await createLedger();
    const result = await executePricedProviderCall({
      ...request,
      ledger,
      logicalKey: "conversation:unknown-usage",
      modelProvider: {
        generateText: async () => ({
          text: "ok",
          model: "gpt-5.6",
          usage: {
            uncachedInputTokens: 3,
            outputTokens: 2,
            audioTokens: 50,
          } as never,
        }),
      },
    });
    expect(result.status).toBe("inconclusive");
  });
});

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
