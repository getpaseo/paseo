import type {
  ProviderInstanceContext,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";

/** The instance cannot launch until the user fixes its configuration. */
export class ProviderInstanceConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderInstanceConfigurationError";
  }
}

/** What the port hands an adapter before any hook runs: saved settings and every stored secret. */
export interface InstanceHookInput {
  settings: Record<string, JsonValue>;
  stored: Readonly<Record<string, string>>;
}

/** What hooks may see, as decided by the adapter. */
export interface InstanceHookView {
  settings: Record<string, JsonValue>;
  secrets: Readonly<Record<string, string>>;
}

/**
 * Where an instance's hooks run. The port owns storage, ownership and sequencing; an adapter owns
 * how a hook is invoked and who validates settings. A hook the provider does not declare is absent.
 */
export interface InstanceHookAdapter {
  /** The settings form. Absent when the provider declares no settings. */
  readonly fields?: readonly ProviderConfigField[];
  /** Validate the saved settings and choose the secrets the hooks see. Throws `ProviderInstanceConfigurationError`. */
  contextFor(input: InstanceHookInput): InstanceHookView | Promise<InstanceHookView>;
  /** Throws `ProviderInstanceConfigurationError` when the view lacks something launching requires. */
  assertLaunchable(view: InstanceHookView): void | Promise<void>;
  resolve?(
    ctx: ProviderInstanceContext,
  ): Promise<ResolvedProviderInstance> | ResolvedProviderInstance;
  prepare?(ctx: ProviderInstanceContext): Promise<void>;
  cleanup?(ctx: ProviderInstanceContext, resolved: ResolvedProviderInstance): Promise<void>;
  signInCommand?(
    ctx: ProviderInstanceContext,
    resolved: ResolvedProviderInstance,
  ): Promise<readonly string[] | undefined> | readonly string[] | undefined;
}
