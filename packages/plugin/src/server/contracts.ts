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
import type { ProviderRegistration } from "./provider.js";
import type { UsageSourceRegistration } from "./usage.js";
import type { PluginLifecycleRegistration } from "./lifecycle.js";
import type { PluginNotifications } from "./notifications.js";
import type { TunnelProviderRegistration } from "./tunnel.js";
import type { WorktreeManagerRegistration } from "./worktree.js";
import type { PluginForgeServerProviderContribution } from "../forge.js";

export interface PluginHandlerContext {
  paseo: PaseoApi;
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
      /** Why the document is unusable; set by hosts that also provide `update()`. */
      code?: PluginSettingsErrorCode;
    };

export type PluginSettingsUpdateResult<Schema extends ZodType, Result> =
  | {
      status: "saved" | "unchanged";
      revision: string;
      values: ZodOutput<Schema>;
      result: Result;
    }
  | {
      status: "invalid";
      revision: string;
      error: string;
      code: PluginSettingsErrorCode;
    };

export interface PluginSettings<Schema extends ZodType> {
  read(): Promise<PluginSettingsState<Schema>>;
  subscribe(listener: (state: PluginSettingsState<Schema>) => void | Promise<void>): PluginCleanup;
  /**
   * Runs one read-modify-write serialized with every other access to this document, including
   * client saves. The mutator receives frozen current values and must decide synchronously;
   * a commit validates against the schema and notifies subscribers and clients like a save.
   */
  update<Result>(
    mutate: (
      current: DeepReadonly<ZodOutput<Schema>>,
    ) => PluginSettingsDecision<ZodInput<Schema>, Result>,
  ): Promise<PluginSettingsUpdateResult<Schema, Result>>;
}

/**
 * Values that stay on the daemon host. Use this for API tokens and anything
 * else a connected client must never receive: settings documents are served
 * over an ordinary RPC, so a token placed there reaches every connected app.
 * Expose a write-only plugin RPC on top when the user needs a UI.
 */
export interface PluginSecretStore {
  get(key: string): Promise<string | null>;
  has(key: string): Promise<boolean>;
  /** Key names only; values are only available through `get`. */
  keys(): Promise<string[]>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** One connected app client, as its latest heartbeat described it. */
export interface PluginClientPresence {
  readonly deviceType: "web" | "mobile";
  readonly appVisible: boolean;
  /** The agent open in the foreground of that client, or null. */
  readonly focusedAgentId: string | null;
  /** The user's last interaction with that client as an ISO timestamp, or null when unparseable. */
  readonly lastActivityAt: string | null;
}

export interface PluginPresence {
  /**
   * Whether some client reported user activity recently enough that Paseo sends in-app
   * notifications instead of push notifications. A plugin that pushes to another channel reads
   * this to follow the same rule.
   */
  readonly userPresent: boolean;
  readonly clients: readonly PluginClientPresence[];
}

export interface PluginServerContext extends PluginLifecycleRegistration {
  readonly paseo: PaseoApi;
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
  notifications: PluginNotifications;
  addForgeServerProvider(contribution: PluginForgeServerProviderContribution): void;
}

export type PluginServerContribution = (server: PluginServerContext) => PluginCleanup;
