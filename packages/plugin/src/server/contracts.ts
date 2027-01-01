import type { PaseoApi } from "@getpaseo/client";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";
import type { PluginRpcContract, PluginSubscriptionContract, PluginWireInput } from "../rpc.js";
import type {
  DeepReadonly,
  PluginSettingsDecision,
  PluginSettingsErrorCode,
  SettingsDefinition,
} from "../settings.js";
import type { PluginCleanup } from "../contracts.js";
import type { AccessAuthenticatorRegistration, PluginAccount, PluginCallOrigin } from "./access.js";
import type { ProviderRegistration } from "./provider.js";
import type { UsageSourceRegistration } from "./usage.js";
import type { PluginLifecycleRegistration } from "./lifecycle.js";
import type { PluginNotifications } from "./notifications.js";
import type { TunnelProviderRegistration } from "./tunnel.js";
import type { WorktreeManagerRegistration } from "./worktree.js";
import type { PluginForgeServerProviderContribution } from "../forge.js";

export interface PluginHandlerContext {
  /** Caller-scoped Paseo API acting as the calling `Account` with its live permissions. */
  readonly paseo: PaseoApi;
  /** The calling daemon account. */
  readonly account: PluginAccount;
  /** Where the call originated. */
  readonly origin: PluginCallOrigin;
}

/** What a subscription handler receives beside its input. */
export interface PluginSubscriptionContext<Event = unknown> extends PluginHandlerContext {
  /**
   * Sends one event to this subscriber. A `Uint8Array` event travels as a binary frame; any other
   * event is JSON and must not contain a `Uint8Array`. Resolves once the event left the plugin
   * process. Events pushed after `signal` aborts are dropped.
   */
  push(event: Event): Promise<void>;
  /** Aborts when the subscriber releases, disconnects, or the plugin stops. */
  signal: AbortSignal;
}

export type PluginSettingsState<Schema extends ZodType> =
  | {
      status: "ready";
      revision: string;
      values: ZodOutput<Schema>;
    }
  | {
      status: "invalid";
      revision: string;
      error: string;
      code?: PluginSettingsErrorCode;
    };

export type PluginSettingsUpdateResult<Schema extends ZodType, Result> =
  | { status: "saved" | "unchanged"; revision: string; values: ZodOutput<Schema>; result: Result }
  | { status: "invalid"; revision: string; error: string; code: PluginSettingsErrorCode };

export interface PluginSettings<Schema extends ZodType> {
  read(): Promise<PluginSettingsState<Schema>>;
  subscribe(listener: (state: PluginSettingsState<Schema>) => void | Promise<void>): PluginCleanup;
  update<Result>(
    mutate: (
      current: DeepReadonly<ZodOutput<Schema>>,
    ) => PluginSettingsDecision<ZodInput<Schema>, Result>,
  ): Promise<PluginSettingsUpdateResult<Schema, Result>>;
}

export interface PluginSecretStore {
  get(key: string): Promise<string | null>;
  has(key: string): Promise<boolean>;
  keys(): Promise<string[]>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface PluginClientPresence {
  readonly deviceType: "web" | "mobile";
  readonly appVisible: boolean;
  readonly focusedAgentId: string | null;
  readonly lastActivityAt: string | null;
}

export interface PluginPresence {
  readonly userPresent: boolean;
  readonly clients: readonly PluginClientPresence[];
}

/** The daemon a server plugin runs in. */
export interface PluginServerHost {
  /** The daemon's server ID, the same value client code reads as `host.id`. */
  readonly id: string;
  /**
   * The daemon's host name, as `paseo.hosts.list()` reports it. Each app can rename its saved
   * hosts, so a client's `host.label` may differ.
   */
  readonly label: string;
}

export interface PluginServerContext extends PluginLifecycleRegistration {
  readonly host: PluginServerHost;
  /**
   * This plugin's writable directory on this daemon, `<PASEO_HOME>/plugin-data/<pluginId>`. It
   * exists before the server entry runs. Paseo keeps it across reload, disable and remove.
   */
  readonly dataDir: string;
  /**
   * The plugin's own `plugin:<id>` service-account client. Use for background timers, webhooks,
   * or explicitly privileged actions; inside RPC and subscription handlers prefer `context.paseo`
   * so requests run with the calling account's identity and permissions.
   */
  readonly paseo: PaseoApi;
  registerAuthenticationSource<
    T extends import("@getpaseo/protocol/agent-types").JsonValue = never,
  >(
    source: import("./authentication.js").AuthenticationSource<T>,
  ): { changed(): void };
  authentication: import("./authentication.js").PluginAuthentication;
  readonly secrets: PluginSecretStore;
  /** The daemon's current view of connected app clients. */
  presence(): Promise<PluginPresence>;
  registerSettings<Schema extends ZodType>(
    definition: SettingsDefinition<Schema>,
  ): PluginSettings<Schema>;
  /**
   * Serves a subscription.
   *
   * - Returning `undefined` synchronously keeps the subscription open until `signal` aborts.
   * - Returning a `PluginCleanup` function (synchronously or from an `async` handler) keeps the
   *   subscription open until `signal` aborts, then invokes the cleanup once (or immediately if
   *   `signal` already aborted during async setup).
   * - Resolving an `async` handler to `undefined` closes the subscription cleanly; async setup
   *   that should remain open must return its cleanup function.
   * - Throwing synchronously refuses the subscription; rejecting a returned promise closes the
   *   subscription with the error.
   */
  handle<InputSchema extends ZodType, EventSchema extends ZodType>(
    contract: PluginSubscriptionContract<InputSchema, EventSchema>,
    handler: (
      input: ZodOutput<InputSchema>,
      context: PluginSubscriptionContext<PluginWireInput<ZodInput<EventSchema>>>,
    ) => void | PluginCleanup | Promise<void | PluginCleanup>,
  ): void;
  handle<InputSchema extends ZodType, OutputSchema extends ZodType>(
    contract: PluginRpcContract<InputSchema, OutputSchema>,
    handler: (
      input: ZodOutput<InputSchema>,
      context: PluginHandlerContext,
    ) => PluginWireInput<ZodInput<OutputSchema>> | Promise<PluginWireInput<ZodInput<OutputSchema>>>,
  ): void;
  registerProvider(provider: ProviderRegistration): void;
  registerUsageSource(source: UsageSourceRegistration): void;
  registerWorktreeManager(manager: WorktreeManagerRegistration): () => void;
  registerTunnelProvider(provider: TunnelProviderRegistration): () => void;
  registerAccessAuthenticator(authenticator: AccessAuthenticatorRegistration): () => void;
  notifications: PluginNotifications;
  addForgeServerProvider(contribution: PluginForgeServerProviderContribution): void;
}

/**
 * The server entry. Paseo waits for a returned promise before the plugin is ready, within its
 * startup timeout.
 */
export type PluginServerContribution = (
  server: PluginServerContext,
) => PluginCleanup | Promise<PluginCleanup>;
