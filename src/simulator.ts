import { AmbiguousProviderError } from "./reconciler.js";
import type {
  LookupCapableAdapter,
  LookupInput,
  LookupResult,
  ProviderAdapter,
  ProviderAttemptDescriptor,
  ProviderCallInput,
  ProviderCallResult,
} from "./reconciler.js";

export type SimulationScenario =
  | {
      readonly kind: "success";
      readonly costMicros: number;
      readonly response: string;
    }
  | {
      readonly kind: "late_success";
      readonly delayMs: number;
      readonly costMicros: number;
      readonly response: string;
    }
  | { readonly kind: "not_sent" }
  | { readonly kind: "transport_error" }
  | { readonly kind: "lost_response" };

interface SimulationOptions {
  readonly scenario: SimulationScenario;
  readonly providerId?: string;
  readonly accountScope?: string;
}

abstract class BaseSimulatedProvider implements ProviderAdapter<
  { prompt: string },
  string
> {
  public readonly providerId: string;
  public readonly accountScope: string;
  protected readonly scenario: SimulationScenario;
  protected readonly lookupResults = new Map<string, LookupResult>();

  protected constructor(options: SimulationOptions) {
    this.scenario = options.scenario;
    this.providerId = options.providerId ?? "simulated";
    this.accountScope = options.accountScope ?? "tenant-a";
  }

  public lookupKeyFor(attempt: ProviderAttemptDescriptor): string {
    return `${this.providerId}:${attempt.attemptToken}`;
  }

  public async call(
    input: ProviderCallInput<{ prompt: string }>,
  ): Promise<ProviderCallResult<string>> {
    const reference = `${this.providerId}:${input.lookupKey}:result`;
    const scenario = this.scenario;
    switch (scenario.kind) {
      case "success":
        this.lookupResults.set(input.lookupKey, {
          kind: "measured",
          costMicros: scenario.costMicros,
          reference,
        });
        return {
          kind: "success",
          response: scenario.response,
          costMicros: scenario.costMicros,
          reference,
        };
      case "late_success":
        await new Promise((resolve) => setTimeout(resolve, scenario.delayMs));
        this.lookupResults.set(input.lookupKey, {
          kind: "measured",
          costMicros: scenario.costMicros,
          reference,
        });
        return {
          kind: "success",
          response: scenario.response,
          costMicros: scenario.costMicros,
          reference,
        };
      case "not_sent":
        this.lookupResults.set(input.lookupKey, {
          kind: "not_sent",
          reference,
        });
        return {
          kind: "not_sent",
          reference,
          reason: "Simulated failure before the network call",
        };
      case "transport_error":
        throw new AmbiguousProviderError(
          "Simulated ambiguous transport failure",
        );
      case "lost_response":
        return new Promise<never>(() => undefined);
    }
  }
}

export class LookupSimulatedProvider
  extends BaseSimulatedProvider
  implements LookupCapableAdapter<{ prompt: string }, string>
{
  public constructor(options: SimulationOptions) {
    super(options);
  }

  public async lookup(input: LookupInput): Promise<LookupResult> {
    return (
      this.lookupResults.get(input.lookupKey) ?? {
        kind: "unknown",
        reference: `${this.providerId}:${input.lookupKey}:lookup`,
      }
    );
  }

  public setLookupResult(lookupKey: string, result: LookupResult): void {
    this.lookupResults.set(lookupKey, result);
  }
}

export class NoLookupSimulatedProvider extends BaseSimulatedProvider {
  public constructor(options: SimulationOptions) {
    super(options);
  }
}
