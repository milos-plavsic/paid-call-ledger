import { createHash } from "node:crypto";

import { z, ZodError } from "zod";

import { LedgerError } from "./domain/errors.js";
import { PaidCallLedger } from "./ledger.js";
import { FileLedgerStore } from "./store/file-store.js";

const HELP = `Usage:
  paid-call-ledger status --ledger <directory>
  paid-call-ledger verify --ledger <directory>
  paid-call-ledger expire --ledger <directory> [--now <ISO timestamp>]
  paid-call-ledger reconcile --ledger <directory> --attempt-id <id> \\
    --outcome <settled_measured|settled_assumed|not_sent> --actor <id> \\
    --rationale <text> --evidence-kind <kind> --evidence-reference <ref> \\
    --evidence-digest <sha256> [--cost-micros <integer>]
`;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

class CliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

function parseFlags(args: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !flag.startsWith("--") || value === undefined) {
      throw new CliUsageError(
        `Expected --flag value, received ${flag ?? "end of input"}`,
      );
    }
    if (flags.has(flag)) throw new CliUsageError(`Duplicate option ${flag}`);
    flags.set(flag, value);
  }
  return flags;
}

function requireFlag(flags: ReadonlyMap<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined)
    throw new CliUsageError(`Missing required option ${name}`);
  return value;
}

function rejectUnknown(
  flags: ReadonlyMap<string, string>,
  allowed: readonly string[],
): void {
  for (const key of flags.keys()) {
    if (!allowed.includes(key))
      throw new CliUsageError(`Unknown option ${key}`);
  }
}

function writeJson(write: (text: string) => void, value: unknown): void {
  write(`${JSON.stringify(value, null, 2)}\n`);
}

function parseCost(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new CliUsageError("--cost-micros must be a non-negative integer");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new CliUsageError("--cost-micros exceeds the safe integer range");
  }
  return parsed;
}

async function runStatus(
  flags: Map<string, string>,
  io: CliIo,
): Promise<number> {
  rejectUnknown(flags, ["--ledger"]);
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory: requireFlag(flags, "--ledger") }),
  });
  writeJson(io.stdout, PaidCallLedger.toJsonStatus(await ledger.status()));
  return 0;
}

async function runVerify(
  flags: Map<string, string>,
  io: CliIo,
): Promise<number> {
  rejectUnknown(flags, ["--ledger"]);
  const store = new FileLedgerStore({
    directory: requireFlag(flags, "--ledger"),
  });
  const result = await store.verify();
  if (!result.ok) {
    writeJson(io.stderr, {
      code: "INTEGRITY_ERROR",
      line: result.line,
      message: result.message,
    });
    return 3;
  }
  writeJson(io.stdout, result);
  return 0;
}

async function runExpire(
  flags: Map<string, string>,
  io: CliIo,
): Promise<number> {
  rejectUnknown(flags, ["--ledger", "--now"]);
  const nowRaw = flags.get("--now");
  const now =
    nowRaw === undefined
      ? undefined
      : z.iso.datetime({ offset: true }).parse(nowRaw);
  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory: requireFlag(flags, "--ledger") }),
    ...(now === undefined ? {} : { clock: () => new Date(now) }),
  });
  writeJson(io.stdout, { expiredAttemptIds: await ledger.expire() });
  return 0;
}

async function runReconcile(
  flags: Map<string, string>,
  io: CliIo,
): Promise<number> {
  const allowed = [
    "--ledger",
    "--attempt-id",
    "--outcome",
    "--actor",
    "--rationale",
    "--evidence-kind",
    "--evidence-reference",
    "--evidence-digest",
    "--cost-micros",
  ];
  rejectUnknown(flags, allowed);
  const directory = requireFlag(flags, "--ledger");
  const attemptId = requireFlag(flags, "--attempt-id");
  const outcome = z
    .enum(["settled_measured", "settled_assumed", "not_sent"])
    .parse(requireFlag(flags, "--outcome"));
  const evidenceKind = z
    .enum([
      "provider_response",
      "late_response",
      "provider_lookup",
      "aggregate_usage",
      "operator_attestation",
      "transport_log",
    ])
    .parse(requireFlag(flags, "--evidence-kind"));
  const actor = requireFlag(flags, "--actor");
  const rationale = requireFlag(flags, "--rationale");
  const reference = requireFlag(flags, "--evidence-reference");
  const digest = z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .parse(requireFlag(flags, "--evidence-digest"));
  const requestedCost = parseCost(flags.get("--cost-micros"));
  if (
    outcome === "not_sent" &&
    requestedCost !== undefined &&
    requestedCost !== 0
  ) {
    throw new CliUsageError("--cost-micros must be 0 for not_sent");
  }
  if (
    outcome === "not_sent" &&
    evidenceKind !== "operator_attestation" &&
    evidenceKind !== "transport_log"
  ) {
    throw new CliUsageError(
      "Manual not_sent reconciliation requires operator_attestation or transport_log evidence",
    );
  }

  const ledger = new PaidCallLedger({
    store: new FileLedgerStore({ directory }),
  });
  const attempt = (await ledger.status()).attempts.get(attemptId);
  if (attempt === undefined) {
    throw new LedgerError("NOT_FOUND", "Attempt was not found", { attemptId });
  }
  const costMicros =
    outcome === "not_sent"
      ? 0
      : outcome === "settled_assumed"
        ? (requestedCost ?? attempt.estimatedCostMicros)
        : requestedCost;
  if (costMicros === undefined) {
    throw new CliUsageError("--cost-micros is required for settled_measured");
  }
  const evidenceId = `ev_cli_${createHash("sha256")
    .update(
      JSON.stringify({
        attemptId,
        evidenceKind,
        provider:
          evidenceKind === "aggregate_usage" ? undefined : attempt.provider,
        measuredCostMicros:
          outcome === "settled_measured" ? costMicros : undefined,
        verdict:
          outcome === "settled_measured"
            ? "measured"
            : outcome === "not_sent" &&
                (evidenceKind === "provider_response" ||
                  evidenceKind === "provider_lookup")
              ? "not_sent"
              : undefined,
        reference,
        digest,
        recordedBy: actor,
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 48)}`;
  await ledger.recordEvidence({
    evidenceId,
    attemptId,
    kind: evidenceKind,
    ...(evidenceKind === "aggregate_usage"
      ? {}
      : { provider: attempt.provider }),
    ...(outcome === "settled_measured"
      ? { measuredCostMicros: costMicros }
      : {}),
    ...(outcome === "settled_measured"
      ? { verdict: "measured" as const }
      : outcome === "not_sent" &&
          (evidenceKind === "provider_response" ||
            evidenceKind === "provider_lookup")
        ? { verdict: "not_sent" as const }
        : {}),
    reference,
    digest,
    recordedBy: actor,
  });
  const decision =
    outcome === "settled_measured"
      ? {
          outcome,
          decidedBy: "operator" as const,
          actor,
          rationale,
          evidenceIds: [evidenceId],
          costMicros,
        }
      : outcome === "settled_assumed"
        ? {
            outcome,
            decidedBy: "operator" as const,
            actor,
            rationale,
            evidenceIds: [evidenceId],
            costMicros,
          }
        : {
            outcome,
            decidedBy: "operator" as const,
            actor,
            rationale,
            evidenceIds: [evidenceId],
            costMicros: 0 as const,
          };
  const resolved = await ledger.resolve({ attemptId, decision });
  writeJson(io.stdout, {
    attemptId,
    status: resolved.status,
    outcome: resolved.decision?.outcome,
    effectiveCostMicros: resolved.effectiveCostMicros.toString(),
    evidenceId,
  });
  return 0;
}

export async function runCli(
  args: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    io.stdout(HELP);
    return 0;
  }
  const [command, ...flagArgs] = args;
  try {
    const flags = parseFlags(flagArgs);
    switch (command) {
      case "status":
        return await runStatus(flags, io);
      case "verify":
        return await runVerify(flags, io);
      case "expire":
        return await runExpire(flags, io);
      case "reconcile":
        return await runReconcile(flags, io);
      default:
        throw new CliUsageError(`Unknown command ${command ?? ""}`);
    }
  } catch (error) {
    if (error instanceof CliUsageError || error instanceof ZodError) {
      writeJson(io.stderr, {
        code: "CLI_USAGE",
        message: error.message,
      });
      return 2;
    }
    if (error instanceof LedgerError) {
      writeJson(io.stderr, {
        code: error.code,
        message: error.message,
        context: error.context,
      });
      return error.code === "INTEGRITY_ERROR" ? 3 : 1;
    }
    writeJson(io.stderr, {
      code: "UNEXPECTED_ERROR",
      message: error instanceof Error ? error.message : String(error),
    });
    return 1;
  }
}
