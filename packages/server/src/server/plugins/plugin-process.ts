import { PluginAgentTools } from "./agent-tools.js";
import { createAuthenticationWorker } from "../authentication/worker.js";
import { PluginHookHandlers } from "./lifecycle/index.js";
import { evaluateBundle } from "./bundle-evaluator.js";
import { safeParseSkippingUnknownVariants } from "@getpaseo/protocol/validation/unknown-variants";
import {
  buildContractPermissionsCatalog,
  PluginProcessRequestSchema,
  TunnelEventSchema,
  TunnelProviderStatusSchema,
  type PluginProcessMessage,
  type PluginProcessRequest,
  type PluginTunnelProviderMetadata,
} from "./plugin-process-protocol.js";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import type {
  SettingsDefinition,
  PluginRpcContract,
  PluginSubscriptionContract,
} from "@getpaseo/plugin";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type {
  AccessAuthenticatorRegistration,
  PluginHandlerContext,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
  PluginNotifications,
  PluginServerContext,
  PluginForgeSerializedError,
  PluginForgeServerProviderContribution,
  PluginForgeServerProviderDescriptor,
  PluginForgeServerService,
  PluginPresence,
  PluginServerContribution,
  PluginWorktreeCreateInput,
  PluginWorktreeRemoveRequest,
  PluginWorktreeRestoreRequest,
  TunnelProviderRegistration,
  WorktreeManagerRegistration,
} from "@getpaseo/plugin/server";
import {
  OPTIONAL_FORGE_SERVICE_METHODS,
  PLUGIN_FORGE_SERVICE_METHODS,
} from "@getpaseo/plugin/internal/forge";
import { toDaemonCaller } from "../authorization/index.js";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { assertPluginWireValue } from "@getpaseo/protocol/binary-frames/index";
import {
  PluginSubscriptionHandlers,
  type PluginSubscriptionHandler,
} from "./subscription-handlers.js";
import { fileURLToPath } from "node:url";
import type { ZodType } from "zod";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import { ProviderConfigFieldSchema } from "@getpaseo/protocol/provider-config";
import {
  buildInstanceContext,
  type WorkerContextResult,
  type WorkerInstanceRequest,
  type WorkerInstanceMetadata,
  type WorkerInstanceOperation,
} from "../agent/provider-instances/worker.js";
import {
  ProviderCatalogRefreshModeSchema,
  parseProviderEvent,
  type ProviderConnection,
  type ProviderRegistration,
  ProviderStatusSchema,
  ProviderInspectionSchema,
  ProviderUpdateCheckSchema,
  ProviderUpdateReportSchema,
  ProviderUpdateResultSchema,
} from "@getpaseo/plugin/server/provider";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DaemonClient, SDK_CLIENT_CAPABILITIES } from "@getpaseo/client/internal/daemon-client";
import { createPluginDaemonTransportFactory } from "./daemon-transport.js";
import { createPluginClientId } from "./plugin-session-identity.js";

import { PluginSettingsStore } from "./settings/index.js";
import { PluginSecretStore } from "./secrets.js";
import { readPluginProviderIcon } from "./provider-icon.js";
import { initializeEnvironmentProxy } from "../network/index.js";
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

const CALL_SCOPE_ENDED_MESSAGE =
  "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";

/**
 * The operation the daemon calls for each instance hook. Validation and registration both read
 * this, and a hook added to the SDK fails to compile here until it is mapped.
 */
const INSTANCE_HOOK_OPERATIONS = {
  resolveInstance: "resolve",
  prepareInstance: "prepare",
  cleanupInstance: "cleanup",
  signInCommand: "sign_in_command",
} as const satisfies Record<
  Exclude<keyof ProviderInstanceHooks, "instanceSettings">,
  Exclude<WorkerInstanceOperation, "context">
>;

const INSTANCE_HOOKS = Object.keys(INSTANCE_HOOK_OPERATIONS) as Array<
  keyof typeof INSTANCE_HOOK_OPERATIONS
>;

/** The fields cross to the daemon as data, so each must be a plain, known field descriptor. */
function validateProviderInstance(
  id: string,
  provider: Pick<ProviderRegistration, "instance" | "command">,
): void {
  const instance = provider.instance;
  if (instance === undefined) return;
  // `connect()` receives the instance's env, unset keys and args only through the launch command.
  if (provider.command === undefined)
    throw new Error(`Plugin provider ${id} declares instance hooks and so requires a command`);
  const settings = instance.instanceSettings;
  if (settings !== undefined) {
    if (typeof settings.schema?.safeParse !== "function")
      throw new Error(`Plugin provider ${id} instanceSettings requires a schema`);
    const fields = ProviderConfigFieldSchema.array().safeParse(
      JSON.parse(JSON.stringify(settings.fields ?? null)),
    );
    if (!fields.success)
      throw new Error(
        `Invalid instanceSettings fields for plugin provider ${id}: ${fields.error.message}`,
      );
  }
  for (const hook of INSTANCE_HOOKS) {
    if (instance[hook] !== undefined && typeof instance[hook] !== "function")
      throw new Error(`Invalid ${hook} callback for plugin provider ${id}`);
  }
}

function validateProviderInstallation(
  id: string,
  installation: ProviderRegistration["installation"],
): void {
  if (installation === undefined) return;
  for (const url of [installation.installUrl, installation.updateUrl]) {
    if (url !== undefined && (typeof url !== "string" || !isHttpUrl(url)))
      throw new Error(`Plugin provider ${id} installation links must be http(s) URLs`);
  }
  if (installation.inspect !== undefined && typeof installation.inspect !== "function")
    throw new Error(`Invalid installation inspect callback for plugin provider ${id}`);
  if (
    installation.checkForUpdates !== undefined &&
    typeof installation.checkForUpdates !== "function"
  )
    throw new Error(`Invalid installation checkForUpdates callback for plugin provider ${id}`);
  if (installation.update !== undefined && typeof installation.update !== "function")
    throw new Error(`Invalid installation update callback for plugin provider ${id}`);
}

function describeForgeProvider(
  providerId: string,
  contribution: PluginForgeServerProviderContribution,
): PluginForgeServerProviderDescriptor {
  return {
    definition: { ...contribution.definition, id: providerId },
    methods: PLUGIN_FORGE_SERVICE_METHODS.filter(
      (method) => typeof contribution.service[method] === "function",
    ),
    authProbeCanThrow: contribution.service.authProbeCanThrow === true,
    supportsCrossRepoCheckoutWithoutRefs:
      contribution.service.supportsCrossRepoCheckoutWithoutRefs === true,
    hasProbeHost: typeof contribution.probeHost === "function",
  };
}

function serializeForgeError(error: unknown): PluginForgeSerializedError {
  if (!error || typeof error !== "object") return { message: String(error) };
  const r = error as Record<string, unknown>;
  const str = (key: string) => (typeof r[key] === "string" ? (r[key] as string) : undefined);
  const kind =
    r.kind === "missing-cli" || r.kind === "auth-failure" || r.kind === "command-error"
      ? r.kind
      : undefined;
  return {
    message: str("message") ?? String(error),
    ...(str("name") ? { name: str("name") } : {}),
    ...(kind ? { kind } : {}),
    ...(str("stderr") !== undefined ? { stderr: str("stderr") } : {}),
    ...(Array.isArray(r.args) && r.args.every((v) => typeof v === "string")
      ? { args: r.args }
      : {}),
    ...(str("cwd") !== undefined ? { cwd: str("cwd") } : {}),
    ...(typeof r.exitCode === "number" || r.exitCode === null ? { exitCode: r.exitCode } : {}),
    ...(str("brand") !== undefined ? { brand: str("brand") } : {}),
    ...(str("binary") !== undefined ? { binary: str("binary") } : {}),
  };
}

export interface PluginWorkerChannel {
  send(message: PluginProcessMessage, callback?: () => void): void;
  onMessage(handler: (message: PluginProcessRequest) => void): () => void;
  disconnect(): void;
}

export function createPluginWorker(options: {
  channel: PluginWorkerChannel;
  contribute: PluginServerContribution;
}): { shutdown(): Promise<void> } {
  const { channel, contribute } = options;
  let settingsStore: PluginSettingsStore | null = null;
  let secretStore: PluginSecretStore | null = null;

  /**
   * Deliberately not an RPC. The daemon never publishes a handler for these, so a
   * plugin's token cannot be fetched by a connected client.
   */
  const secrets = {
    get: (key: string) => requireSecretStore().get(key),
    has: (key: string) => requireSecretStore().has(key),
    keys: () => requireSecretStore().keys(),
    set: (key: string, value: string) => requireSecretStore().set(key, value),
    delete: (key: string) => requireSecretStore().delete(key),
  };

  const pendingPresence = new Map<
    string,
    { resolve: (presence: PluginPresence) => void; reject: (error: Error) => void }
  >();

  // Presence lives in the daemon's WebSocket server, so the worker asks for it over its channel.
  function presence(): Promise<PluginPresence> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      pendingPresence.set(requestId, { resolve, reject });
      send({ type: "presence.request", requestId });
    });
  }

  function requireSecretStore(): PluginSecretStore {
    if (!secretStore) throw new Error("Plugin secret storage is unavailable");
    return secretStore;
  }
  function registerSettings<Schema extends ZodType>(definition: SettingsDefinition<Schema>) {
    if (!settingsStore) throw new Error("Plugin settings storage is unavailable");
    const handlers = settingsStore.register(definition);
    register(handlers.read.contract, handlers.read.handle);
    register(handlers.write.contract, (input) =>
      handlers.write.handle(handlers.write.contract.input.parse(input)),
    );
    register(handlers.reset.contract, (input) =>
      handlers.reset.handle(handlers.reset.contract.input.parse(input)),
    );
    return handlers.settings;
  }

  type RpcHandler = (input: unknown, context: PluginHandlerContext) => unknown | Promise<unknown>;

  interface RegisteredRpc {
    contract: PluginRpcContract;
    handler: RpcHandler;
  }

  const agentTools = new PluginAgentTools();
  const auth = createAuthenticationWorker({ send: (message) => channel.send(message) });
  const hooks = new PluginHookHandlers(() => {
    send({ type: "hooks.changed", hooks: hooks.catalog() });
  }, agentTools);
  const handlers = new Map<string, RegisteredRpc>();
  const subscriptions = new PluginSubscriptionHandlers({ send, sendAndWait });
  const providers = new Map<string, ProviderRegistration>();
  const usageSources = new Map<string, UsageSourceRegistration>();
  const tunnelProviders = new Map<string, TunnelProviderRegistration>();
  const tunnelStatusRequests = new Map<string, AbortController>();
  const activeTunnels = new Map<
    string,
    {
      providerId: string;
      controller: AbortController;
      abortedByHost: boolean;
      done: Promise<void>;
    }
  >();
  let worktreeManager: WorktreeManagerRegistration | null = null;
  const worktreeRequests = new Map<string, AbortController>();
  const accessAuthenticators = new Map<string, AccessAuthenticatorRegistration>();
  const accessAuthRequests = new Map<string, AbortController>();
  let readySent = false;
  const providerConnections = new Map<
    string,
    { connection: ProviderConnection; unsubscribe: () => void; closing?: Promise<void> }
  >();
  const pendingProviderConnections = new Map<string, { tombstoned: boolean }>();
  const installationRequests = new Map<string, AbortController>();
  const notificationRequests = new Map<
    string,
    {
      resolve: (result: PluginNotificationSendResult) => void;
      reject: (error: Error) => void;
    }
  >();
  const forgeProviders = new Map<string, PluginForgeServerProviderContribution>();
  const disposedForgeProviders = new Set<string>();
  let cleanup: (() => void | Promise<void>) | null = null;
  let daemonClient: DaemonClient | null = null;
  let paseo: PaseoApi | null = null;
  let initializedPluginId = "";
  let initializedAppVersion = "";
  const scopedApis = new Set<{ dispose(): Promise<void> }>();
  let stopping = false;
  function send(message: PluginProcessMessage): void {
    channel.send(message);
  }

  function sendAndWait(message: PluginProcessMessage): Promise<void> {
    return new Promise((resolve) => {
      channel.send(message, () => resolve());
    });
  }

  function jsonTransportValue<Value>(value: Value): Value {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("Provider value is not JSON-serializable");
    return JSON.parse(encoded) as Value;
  }

  function validateMethod(method: string): string {
    const normalized = method.trim();
    if (!/^[a-z][a-z0-9._-]*$/.test(normalized)) {
      throw new Error(`Invalid plugin RPC method: ${method}`);
    }
    if (handlers.has(normalized) || subscriptions.has(normalized)) {
      throw new Error(`Duplicate plugin RPC method: ${normalized}`);
    }
    return normalized;
  }

  function registerSubscription(
    contract: PluginSubscriptionContract,
    handler: PluginSubscriptionHandler,
  ): void {
    if (typeof handler !== "function") {
      throw new Error(`Plugin subscription ${contract.name} must provide a handler`);
    }
    const method = validateMethod(contract.name);
    subscriptions.register({ ...contract, name: method }, handler);
  }

  // One name serves either an RPC or a subscription; the contract says which.
  const handle = ((
    contract: PluginRpcContract | PluginSubscriptionContract,
    handler: (input: unknown, context: never) => unknown,
  ) => {
    if ("event" in contract) {
      // The subscription handlers parse the input once and pass the result here.
      registerSubscription(contract, handler as PluginSubscriptionHandler);
      return;
    }
    register(contract, (input, context) => handler(input, context as never));
  }) as PluginServerContext["handle"];

  function register(contract: PluginRpcContract, handler: RpcHandler): void {
    if (typeof handler !== "function") {
      throw new Error(`Plugin RPC ${contract.name} must provide a handler`);
    }
    const method = validateMethod(contract.name);
    handlers.set(method, { contract: { ...contract, name: method }, handler });
  }

  function registerProvider(provider: ProviderRegistration): void {
    const id = provider.id.trim();
    if (!/^[a-z][a-z0-9._-]*$/.test(id)) {
      throw new Error(`Invalid plugin provider ID: ${provider.id}`);
    }
    if (!provider.label.trim()) throw new Error(`Plugin provider ${id} requires a label`);
    if (typeof provider.connect !== "function") {
      throw new Error(`Plugin provider ${id} must implement connect()`);
    }
    if (
      provider.catalogRefresh !== undefined &&
      !ProviderCatalogRefreshModeSchema.safeParse(provider.catalogRefresh).success
    ) {
      throw new Error(`Invalid catalogRefresh mode for plugin provider ${id}`);
    }
    if (
      provider.getCatalogCacheKey !== undefined &&
      typeof provider.getCatalogCacheKey !== "function"
    ) {
      throw new Error(`Invalid catalogue key callback for plugin provider ${id}`);
    }
    if (provider.status !== undefined && typeof provider.status !== "function")
      throw new Error(`Invalid status callback for plugin provider ${id}`);
    if (
      provider.docsUrl !== undefined &&
      (typeof provider.docsUrl !== "string" || !isHttpUrl(provider.docsUrl))
    )
      throw new Error(`Plugin provider ${id} docsUrl must be an http(s) URL`);
    validateProviderInstallation(id, provider.installation);
    validateProviderInstance(id, provider);
    if (
      provider.command !== undefined &&
      (provider.command.length === 0 ||
        provider.command.some((part) => typeof part !== "string" || !part.trim()))
    )
      throw new Error(`Invalid command for plugin provider ${id}`);
    if (providers.has(id)) throw new Error(`Duplicate plugin provider ID: ${id}`);
    providers.set(id, { ...provider, id });
  }

  function isOptionalStringList(values: unknown): boolean {
    return (
      values === undefined ||
      (Array.isArray(values) &&
        values.every((entry) => typeof entry === "string" && entry.trim().length > 0))
    );
  }

  function registerUsageSource(source: UsageSourceRegistration): void {
    const id = source.id.trim();
    if (
      !/^[a-z][a-z0-9._-]*$/.test(id) ||
      !source.label.trim() ||
      typeof source.fetch !== "function" ||
      typeof source.discover !== "function" ||
      !source.input ||
      typeof source.input.parseAsync !== "function" ||
      (source.refresh !== undefined &&
        source.refresh !== "automatic" &&
        source.refresh !== "manual") ||
      (source.cacheTtlMs !== undefined &&
        (typeof source.cacheTtlMs !== "number" ||
          !Number.isFinite(source.cacheTtlMs) ||
          source.cacheTtlMs <= 0)) ||
      !isOptionalStringList(source.providers) ||
      !isOptionalStringList(source.locatorEnvKeys)
    ) {
      throw new Error(`Invalid usage source: ${source.id}`);
    }
    if (usageSources.has(id)) throw new Error(`Duplicate usage source: ${id}`);
    usageSources.set(id, { ...source, id });
  }

  function worktreeManagerCapabilities() {
    if (!worktreeManager) return null;
    return {
      hasRemove: worktreeManager.remove !== undefined,
      hasRestore: worktreeManager.restore !== undefined,
    };
  }

  function registerWorktreeManager(manager: WorktreeManagerRegistration): () => void {
    if (!manager || typeof manager.create !== "function") {
      throw new Error("Plugin worktree manager must implement create()");
    }
    if (manager.remove !== undefined && typeof manager.remove !== "function") {
      throw new Error("Invalid remove callback for plugin worktree manager");
    }
    if (manager.restore !== undefined && typeof manager.restore !== "function") {
      throw new Error("Invalid restore callback for plugin worktree manager");
    }
    if (worktreeManager !== null) {
      throw new Error("Plugin already registered a worktree manager");
    }
    worktreeManager = manager;
    send({ type: "worktree_manager.changed", worktreeManager: worktreeManagerCapabilities() });
    return () => {
      if (worktreeManager !== manager) return;
      worktreeManager = null;
      send({ type: "worktree_manager.changed", worktreeManager: null });
    };
  }

  function accessAuthenticatorIds(): string[] {
    return [...accessAuthenticators.keys()].sort();
  }

  function registerAccessAuthenticator(authenticator: AccessAuthenticatorRegistration): () => void {
    const id = typeof authenticator?.id === "string" ? authenticator.id.trim() : "";
    if (!id || typeof authenticator.authenticate !== "function") {
      throw new Error("Access authenticator must define an id and authenticate()");
    }
    if (accessAuthenticators.has(id)) {
      throw new Error(`Duplicate access authenticator: ${id}`);
    }
    accessAuthenticators.set(id, authenticator);
    if (readySent) {
      send({ type: "access_authenticators.changed", ids: accessAuthenticatorIds() });
    }
    return () => {
      if (!accessAuthenticators.delete(id)) return;
      if (readySent) {
        send({ type: "access_authenticators.changed", ids: accessAuthenticatorIds() });
      }
    };
  }

  function tunnelProviderCatalog(): PluginTunnelProviderMetadata[] {
    return [...tunnelProviders.values()]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((provider) => {
        const entry: PluginTunnelProviderMetadata = {
          id: provider.id,
          label: provider.label,
        };
        if (provider.description !== undefined) entry.description = provider.description;
        if (provider.docsUrl !== undefined) entry.docsUrl = provider.docsUrl;
        return entry;
      });
  }

  function registerTunnelProvider(provider: TunnelProviderRegistration): () => void {
    const id = typeof provider?.id === "string" ? provider.id.trim() : "";
    if (!/^[a-z][a-z0-9._-]*$/.test(id)) {
      throw new Error(`Invalid tunnel provider ID: ${provider?.id}`);
    }
    if (typeof provider.label !== "string" || !provider.label.trim()) {
      throw new Error(`Tunnel provider ${id} requires a label`);
    }
    if (typeof provider.status !== "function") {
      throw new Error(`Tunnel provider ${id} must implement status()`);
    }
    if (typeof provider.open !== "function") {
      throw new Error(`Tunnel provider ${id} must implement open()`);
    }
    if (
      provider.docsUrl !== undefined &&
      (typeof provider.docsUrl !== "string" || !isHttpUrl(provider.docsUrl))
    ) {
      throw new Error(`Tunnel provider ${id} docsUrl must be an http(s) URL`);
    }
    if (tunnelProviders.has(id)) {
      throw new Error(`Duplicate tunnel provider ID: ${id}`);
    }
    const registered: TunnelProviderRegistration = {
      ...provider,
      id,
      label: provider.label.trim(),
    };
    tunnelProviders.set(id, registered);
    if (readySent && !stopping) {
      send({ type: "tunnel_providers.changed", tunnelProviders: tunnelProviderCatalog() });
    }
    return () => {
      if (tunnelProviders.get(id) !== registered) return;
      tunnelProviders.delete(id);
      for (const active of activeTunnels.values()) {
        if (active.providerId === id) {
          active.abortedByHost = true;
          active.controller.abort(new Error(`Tunnel provider unregistered: ${id}`));
        }
      }
      if (readySent && !stopping) {
        send({ type: "tunnel_providers.changed", tunnelProviders: tunnelProviderCatalog() });
      }
    };
  }

  const notifications: PluginNotifications = {
    send(input: PluginNotificationSendInput): Promise<PluginNotificationSendResult> {
      if (stopping) {
        return Promise.reject(new Error("Plugin is stopping"));
      }
      let payload: unknown;
      try {
        payload = jsonTransportValue(input);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      const requestId = randomUUID();
      return new Promise<PluginNotificationSendResult>((resolve, reject) => {
        notificationRequests.set(requestId, { resolve, reject });
        send({
          type: "notification.send",
          requestId,
          input: payload,
        });
      });
    },
  };

  /** What the daemon needs to run this provider's instance hooks: serializable fields and hook names. */
  function instanceMetadata(instanceHooks: ProviderInstanceHooks): WorkerInstanceMetadata {
    const operations: WorkerInstanceOperation[] = [];
    // The schema lives here, so a provider with settings is also asked to validate them here.
    if (instanceHooks.instanceSettings) operations.push("context");
    for (const hook of INSTANCE_HOOKS) {
      if (instanceHooks[hook]) operations.push(INSTANCE_HOOK_OPERATIONS[hook]);
    }
    return {
      ...(instanceHooks.instanceSettings
        ? { fields: instanceHooks.instanceSettings.fields.map((field) => ({ ...field })) }
        : {}),
      operations,
    };
  }

  function providerMetadata(provider: ProviderRegistration) {
    return {
      id: provider.id,
      label: provider.label,
      description: provider.description,
      iconPath: provider.icon,
      docsUrl: provider.docsUrl,
      requiresConfiguration: provider.requiresConfiguration,
      catalogRefresh: provider.catalogRefresh,
      hasCatalogCacheKey: provider.getCatalogCacheKey !== undefined,
      hasStatus: provider.status !== undefined,
      ...instanceLaunchMetadata(provider),
      installation: provider.installation
        ? {
            installUrl: provider.installation.installUrl,
            updateUrl: provider.installation.updateUrl,
            hasInspect: provider.installation.inspect !== undefined,
            hasCheckForUpdates: provider.installation.checkForUpdates !== undefined,
            hasUpdate: provider.installation.update !== undefined,
          }
        : undefined,
      launchWrap: provider.launchWrap,
      authentication: provider.authentication,
    };
  }

  function instanceLaunchMetadata(provider: ProviderRegistration) {
    return provider.instance
      ? { command: provider.command, instance: instanceMetadata(provider.instance) }
      : { command: provider.command };
  }

  /** Handles installation requests; returns false for any other message. */
  function handleInstallationMessage(message: PluginProcessRequest): boolean {
    if (message.type === "provider.installation.cancel") {
      installationRequests
        .get(message.requestId)
        ?.abort(new Error("Installation request canceled"));
      return true;
    }
    if (
      message.type !== "provider.installation.inspect" &&
      message.type !== "provider.installation.check_updates" &&
      message.type !== "provider.installation.update"
    )
      return false;
    const controller = new AbortController();
    installationRequests.set(message.requestId, controller);
    const context = { launch: message.request.launch, signal: controller.signal };
    const installedVersion =
      message.type === "provider.installation.check_updates"
        ? message.request.installedVersion
        : undefined;
    void (async () => {
      const installation = providers.get(message.providerId)?.installation;
      if (message.type === "provider.installation.update") {
        if (!installation?.update)
          throw new Error(`Provider has no update capability: ${message.providerId}`);
        let settled = false;
        const report = (event: unknown) => {
          const parsed = ProviderUpdateReportSchema.safeParse(event);
          if (settled || !parsed.success) return;
          send({
            type: "provider.installation.report",
            requestId: message.requestId,
            report: parsed.data,
          });
        };
        try {
          return ProviderUpdateResultSchema.parse(
            await installation.update({ ...context, report }),
          );
        } finally {
          settled = true;
        }
      }
      if (message.type === "provider.installation.inspect") {
        if (!installation?.inspect)
          throw new Error(`Provider has no inspect capability: ${message.providerId}`);
        return ProviderInspectionSchema.parse(await installation.inspect(context));
      }
      if (!installation?.checkForUpdates)
        throw new Error(`Provider has no checkForUpdates capability: ${message.providerId}`);
      return ProviderUpdateCheckSchema.parse(
        await installation.checkForUpdates({ ...context, installedVersion }),
      );
    })()
      .then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      )
      .finally(() => installationRequests.delete(message.requestId));
    return true;
  }

  async function connectProvider(
    message: Extract<PluginProcessRequest, { type: "provider.connect" }>,
  ): Promise<void> {
    if (stopping) throw new Error("Plugin is stopping");
    const provider = providers.get(message.providerId);
    if (!provider) throw new Error(`Unknown plugin provider: ${message.providerId}`);
    if (
      providerConnections.has(message.connectionId) ||
      pendingProviderConnections.has(message.connectionId)
    ) {
      throw new Error(`Duplicate provider connection: ${message.connectionId}`);
    }
    const pending = { tombstoned: false };
    pendingProviderConnections.set(message.connectionId, pending);
    let connection: ProviderConnection;
    try {
      connection = await provider.connect(message.request);
    } catch (error) {
      pendingProviderConnections.delete(message.connectionId);
      if (pending.tombstoned || stopping) return;
      throw error;
    }
    pendingProviderConnections.delete(message.connectionId);
    if (pending.tombstoned || stopping) {
      await connection.close().catch(() => undefined);
      return;
    }
    let unsubscribe = () => {};
    unsubscribe = connection.onEvent((event) => {
      try {
        // An event kind this daemon does not know is dropped; a malformed event closes the connection.
        const parsed = parseProviderEvent(jsonTransportValue(event));
        if (!parsed) return;
        send({ type: "provider.event", connectionId: message.connectionId, event: parsed });
      } catch (error) {
        providerConnections.delete(message.connectionId);
        unsubscribe();
        void connection.close().catch(() => undefined);
        send({
          type: "provider.closed",
          connectionId: message.connectionId,
          error: describeError(error),
        });
      }
    });
    providerConnections.set(message.connectionId, { connection, unsubscribe });
    send({
      type: "provider.connected",
      connectionId: message.connectionId,
      version: connection.version,
      capabilities: connection.capabilities,
    });
  }

  async function sendProviderInput(
    message: Extract<PluginProcessRequest, { type: "provider.send" }>,
  ): Promise<void> {
    if (stopping) throw new Error("Plugin is stopping");
    const current = providerConnections.get(message.connectionId);
    if (!current) throw new Error(`Unknown provider connection: ${message.connectionId}`);
    if (current.closing) throw new Error("Provider connection is closing");
    await current.connection.send(message.input);
    send({
      type: "provider.accepted",
      connectionId: message.connectionId,
      acceptanceId: message.acceptanceId,
    });
  }

  // The connection stays registered until its close has reported, so shutdown
  // waits for a close already in flight instead of disconnecting underneath it.
  async function closeProviderConnection(connectionId: string): Promise<void> {
    const current = providerConnections.get(connectionId);
    if (!current) return;
    if (current.closing) return current.closing;
    const closing = (async () => {
      current.unsubscribe();
      try {
        await current.connection.close();
        send({ type: "provider.closed", connectionId });
      } catch (error) {
        send({ type: "provider.closed", connectionId, error: describeError(error) });
      } finally {
        providerConnections.delete(connectionId);
      }
    })();
    current.closing = closing;
    return closing;
  }

  function validateForgeProviderId(providerId: string): string {
    const normalized = providerId.trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(normalized)) {
      throw new Error(`Invalid plugin forge provider id: ${providerId}`);
    }
    if (forgeProviders.has(normalized)) {
      throw new Error(`Duplicate plugin forge provider id: ${normalized}`);
    }
    return normalized;
  }

  function registerForgeProvider(contribution: PluginForgeServerProviderContribution): void {
    if (!contribution || typeof contribution !== "object") {
      throw new Error("Plugin forge provider contribution must be an object");
    }
    const providerId = validateForgeProviderId(contribution.definition?.id ?? "");
    if (!contribution.service || typeof contribution.service !== "object") {
      throw new Error(`Plugin forge provider ${providerId} must provide a service`);
    }
    for (const method of PLUGIN_FORGE_SERVICE_METHODS) {
      if (OPTIONAL_FORGE_SERVICE_METHODS.has(method)) continue;
      if (typeof contribution.service[method] !== "function") {
        throw new Error(`Plugin forge provider ${providerId} must implement ${method}`);
      }
    }
    forgeProviders.set(providerId, {
      ...contribution,
      definition: { ...contribution.definition, id: providerId },
    });
  }

  const transportFactory = createPluginDaemonTransportFactory({
    send,
    onMessage(handler) {
      return channel.onMessage(handler);
    },
  });

  function createPluginDaemonClient(clientOptions: {
    url: string;
    clientId: string;
    appVersion: string;
    reconnect: boolean;
    transportFactory: typeof transportFactory;
    closedMessage?: string;
  }): DaemonClient {
    return new DaemonClient({
      url: clientOptions.url,
      clientId: clientOptions.clientId,
      clientType: "cli",
      appVersion: clientOptions.appVersion,
      reconnect: { enabled: clientOptions.reconnect },
      transportFactory: clientOptions.transportFactory,
      closedMessage: clientOptions.closedMessage,
      capabilities: { ...SDK_CLIENT_CAPABILITIES, [CLIENT_CAPS.projectlessWorkspaces]: true },
      // The channel is a pipe to the daemon (or an in-process queue for built-in plugins); its
      // loss is reported directly, so a 10 s ping would only wake both sides.
      livenessHeartbeat: false,
    });
  }

  async function openScopedPaseo(callScopeId: string): Promise<{
    paseo: PaseoApi;
    dispose(): Promise<void>;
  }> {
    let closePromise: Promise<void> | null = null;
    const client = createPluginDaemonClient({
      url: `ipc://plugin/${encodeURIComponent(initializedPluginId)}/scope/${encodeURIComponent(callScopeId)}`,
      clientId: `${createPluginClientId(initializedPluginId)}:scope:${callScopeId}`,
      appVersion: initializedAppVersion,
      reconnect: false,
      closedMessage: CALL_SCOPE_ENDED_MESSAGE,
      transportFactory: createPluginDaemonTransportFactory(
        {
          send(message) {
            if (message.type === "paseo_close") {
              closePromise ??= sendAndWait(message);
              return;
            }
            send(message);
          },
          onMessage(handler) {
            return channel.onMessage(handler);
          },
        },
        callScopeId,
        // A handler that never uses `context.paseo` then costs the daemon no session. Both clients talk
        // to the same daemon, so what the plugin's own one knows about it holds here too.
        daemonClient?.getLastServerInfoMessage(),
      ),
    });
    const api = createPaseoApi(client);
    let disposed = false;
    const scope = {
      paseo: api,
      async dispose(): Promise<void> {
        if (disposed) return;
        disposed = true;
        scopedApis.delete(scope);
        await api.dispose().catch(() => undefined);
        await client.close().catch(() => undefined);
        // The transport sends paseo_close on close(); only send directly if it never opened.
        await (closePromise ?? sendAndWait({ type: "paseo_close", callScopeId }));
      },
    };
    scopedApis.add(scope);
    try {
      await client.connect();
    } catch (error) {
      await scope.dispose();
      throw error;
    }
    return scope;
  }

  function rpcPermissionsCatalog(): Record<string, DaemonPermission[]> {
    return buildContractPermissionsCatalog(handlers);
  }

  async function initialize(message: Extract<PluginProcessRequest, { type: "initialize" }>) {
    initializedPluginId = message.pluginId;
    initializedAppVersion = message.appVersion;
    daemonClient = createPluginDaemonClient({
      url: `ipc://plugin/${encodeURIComponent(message.pluginId)}`,
      clientId: createPluginClientId(message.pluginId),
      appVersion: message.appVersion,
      // The runtime re-attaches a session when the daemon drops this socket.
      reconnect: true,
      transportFactory,
    });
    paseo = createPaseoApi(daemonClient);
    await daemonClient.connect();
    settingsStore = message.settingsDirectory
      ? new PluginSettingsStore(message.settingsDirectory, (settingsId) =>
          send({ type: "settings.changed", settingsId }),
        )
      : null;
    secretStore = message.settingsDirectory
      ? new PluginSecretStore(message.settingsDirectory)
      : null;
    await mkdir(message.dataDir, { recursive: true });
    const contributedCleanup = await contribute({
      host: message.host,
      dataDir: message.dataDir,
      paseo,
      handle,
      secrets,
      presence,
      registerProvider,
      registerUsageSource,
      registerWorktreeManager,
      registerTunnelProvider,
      registerAccessAuthenticator,
      registerAuthenticationSource: auth.register,
      authentication: auth.authentication,
      registerSettings,
      notifications,
      addHook: hooks.addHook,
      on: hooks.on,
      before: hooks.before,
      addForgeServerProvider: registerForgeProvider,
    });
    if (typeof contributedCleanup !== "function") {
      throw new Error("Plugin contribution must return a cleanup function");
    }
    cleanup = contributedCleanup;
    const usageSourceMetadata = await Promise.all(
      [...usageSources.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(async (source) => ({
          id: source.id,
          label: source.label,
          provider: source.provider,
          providers: source.providers?.map((provider) => provider.trim()),
          locatorEnvKeys: source.locatorEnvKeys?.map((key) => key.trim()),
          refresh: source.refresh,
          cacheTtlMs: source.cacheTtlMs,
          icon: source.icon
            ? await readPluginProviderIcon(message.pluginDirectory, source.icon)
            : undefined,
        })),
    );
    send({
      type: "ready",
      methods: [...handlers.keys()].sort(),
      subscriptions: subscriptions.catalog(),
      methodPermissions: rpcPermissionsCatalog(),
      subscriptionPermissions: subscriptions.permissionsCatalog(),
      hooks: hooks.catalog(),
      worktreeManager: worktreeManagerCapabilities(),
      tunnelProviders: tunnelProviderCatalog(),
      accessAuthenticators: accessAuthenticatorIds(),
      providers: [...providers.values()]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(providerMetadata),
      usageSources: usageSourceMetadata,
      forgeProviders: [...forgeProviders]
        .map(([providerId, contribution]) => describeForgeProvider(providerId, contribution))
        .sort((left, right) => left.definition.id.localeCompare(right.definition.id)),
      authenticationSources: await Promise.all(
        auth.catalog().map(async (source) => {
          if (source.icon)
            source.icon = await readPluginProviderIcon(message.pluginDirectory, source.icon);
          return source;
        }),
      ),
    });
    readySent = true;
  }

  let shutdownPromise: Promise<void> | null = null;
  function shutdown(): Promise<void> {
    shutdownPromise ??= stop();
    return shutdownPromise;
  }
  async function stop(): Promise<void> {
    stopping = true;
    const releaseApi = paseo
      ?.dispose()
      .catch((error) => console.error("Plugin API cleanup failed", error));
    hooks.close();
    agentTools.close();
    const releaseSubscriptions = subscriptions.releaseAll();
    const authenticationClosed = auth.close();
    for (const pending of pendingProviderConnections.values()) pending.tombstoned = true;
    for (const request of installationRequests.values())
      request.abort(new Error("Plugin is stopping"));
    for (const request of worktreeRequests.values()) request.abort(new Error("Plugin is stopping"));
    for (const request of tunnelStatusRequests.values())
      request.abort(new Error("Plugin is stopping"));
    const closingTunnels: Promise<void>[] = [];
    for (const active of activeTunnels.values()) {
      active.abortedByHost = true;
      active.controller.abort(new Error("Plugin is stopping"));
      closingTunnels.push(active.done);
    }
    await Promise.allSettled(closingTunnels);
    tunnelProviders.clear();
    for (const pending of notificationRequests.values())
      pending.reject(new Error("Plugin is stopping"));
    notificationRequests.clear();
    worktreeManager = null;
    for (const controller of accessAuthRequests.values()) {
      controller.abort(new Error("Plugin is stopping"));
    }
    accessAuthRequests.clear();
    accessAuthenticators.clear();
    const currentCleanup = cleanup;
    cleanup = null;
    try {
      await currentCleanup?.();
    } catch (error) {
      console.error("Plugin cleanup failed", error);
    }
    await Promise.all([...providerConnections.keys()].map(closeProviderConnection));
    await authenticationClosed;
    await releaseSubscriptions;
    for (const [providerId, contribution] of forgeProviders) {
      if (disposedForgeProviders.has(providerId)) continue;
      disposedForgeProviders.add(providerId);
      try {
        await contribution.service.dispose?.();
      } catch (error) {
        console.error(`Plugin forge provider cleanup failed: ${providerId}`, error);
      }
    }
    await Promise.all([...scopedApis].map((scope) => scope.dispose()));
    await releaseApi;
    await daemonClient?.close().catch(() => undefined);
    await sendAndWait({ type: "paseo_close" });
    daemonClient = null;
    paseo = null;
    for (const pending of pendingPresence.values()) pending.reject(new Error("Plugin stopped"));
    pendingPresence.clear();
    channel.disconnect();
  }

  function handleUsageRequest(
    message: Extract<PluginProcessRequest, { type: "usage.fetch" | "usage.discover" }>,
  ): void {
    void (async () => {
      const source = usageSources.get(message.sourceId);
      if (!source) throw new Error(`Unknown usage source: ${message.sourceId}`);
      if (message.type === "usage.discover")
        return jsonTransportValue(await source.discover(message.scope));
      const input = await source.input.parseAsync(message.input);
      return jsonTransportValue(await source.fetch(input));
    })().then(
      (output) => send({ type: "result", requestId: message.requestId, output }),
      (error) => send({ type: "error", requestId: message.requestId, error: describeError(error) }),
    );
  }

  function handleForgeInvocation(
    message: Extract<PluginProcessRequest, { type: "invoke_forge" }>,
  ): void {
    const contribution = forgeProviders.get(message.providerId);
    if (!contribution) {
      send({
        type: "forge_error",
        requestId: message.requestId,
        error: { message: `Unknown forge provider: ${message.providerId}` },
      });
      return;
    }
    const invocation = Promise.resolve().then(() => {
      if (message.method === "probeHost") {
        if (!contribution.probeHost) {
          throw new Error(`Forge provider ${message.providerId} has no host probe`);
        }
        return contribution.probeHost(message.input as string);
      }
      const method = contribution.service[message.method];
      if (typeof method !== "function") {
        throw new Error(
          `Forge provider ${message.providerId} does not implement ${message.method}`,
        );
      }
      const invokeMethod = method as (this: PluginForgeServerService, input?: unknown) => unknown;
      if (message.method === "dispose") {
        disposedForgeProviders.add(message.providerId);
        return invokeMethod.call(contribution.service);
      }
      return invokeMethod.call(contribution.service, message.input);
    });
    void invocation.then(
      (output) => send({ type: "result", requestId: message.requestId, output }),
      (error) =>
        send({
          type: "forge_error",
          requestId: message.requestId,
          error: serializeForgeError(error),
        }),
    );
  }

  function rejectWhileStopping(message: PluginProcessRequest): void {
    if (
      message.type === "provider.status" ||
      message.type === "provider.installation.inspect" ||
      message.type === "provider.installation.check_updates" ||
      message.type === "provider.installation.update" ||
      message.type === "provider.catalog_key" ||
      message.type === "provider.instance" ||
      message.type === "usage.fetch" ||
      message.type === "usage.discover" ||
      message.type === "worktree.create" ||
      message.type === "worktree.remove" ||
      message.type === "worktree.restore" ||
      message.type === "tunnel.status" ||
      message.type === "subscribe"
    ) {
      send({ type: "error", requestId: message.requestId, error: "Plugin is stopping" });
    } else if (message.type === "tunnel.open") {
      send({
        type: "tunnel.closed",
        exposureId: message.exposureId,
        error: "Plugin is stopping",
      });
    } else if (message.type === "tunnel.close") {
      if (!activeTunnels.has(message.exposureId)) {
        send({ type: "tunnel.closed", exposureId: message.exposureId });
      }
    } else if (message.type === "provider.connect") {
      send({
        type: "provider.connect_failed",
        connectionId: message.connectionId,
        error: "Plugin is stopping",
      });
    } else if (message.type === "provider.send") {
      send({
        type: "provider.rejected",
        connectionId: message.connectionId,
        acceptanceId: message.acceptanceId,
        error: "Plugin is stopping",
      });
    } else if (message.type === "provider.close") {
      send({ type: "provider.closed", connectionId: message.connectionId });
    }
  }

  function handleToolMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "tool.call" | "tool.cancel" | "tools.detach" }
  > {
    if (message.type === "tools.detach") {
      agentTools.detach(message.agentId);
      return true;
    }
    if (message.type === "tool.cancel") {
      agentTools.cancel(message.requestId);
      return true;
    }
    if (message.type === "tool.call") {
      if (!paseo) {
        send({ type: "error", requestId: message.requestId, error: "Plugin API unavailable" });
        return true;
      }
      void agentTools
        .call({
          requestId: message.requestId,
          agent: message.agent,
          name: message.name,
          input: message.input,
          paseo,
          notifications,
        })
        .then((output) =>
          send({
            type: "result",
            requestId: message.requestId,
            output: jsonTransportValue(output),
          }),
        )
        .catch((error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
        );
      return true;
    }
    return false;
  }

  function handleSubscriptionMessage(
    message: Extract<PluginProcessRequest, { type: "subscribe" | "unsubscribe" }>,
  ): void {
    if (message.type === "unsubscribe") {
      subscriptions.release(message.subscriptionId);
      return;
    }
    if (!paseo) {
      send({ type: "error", requestId: message.requestId, error: "Plugin API unavailable" });
      return;
    }
    if (!message.callScopeId) {
      subscriptions.start(message, paseo);
      return;
    }
    const callScopeId = message.callScopeId;
    subscriptions.start(message, () => openScopedPaseo(callScopeId));
  }

  /** Handles a provider's status, catalogue key and installation requests; false for others. */
  function handleProviderQueryMessage(message: PluginProcessRequest): message is Extract<
    PluginProcessRequest,
    {
      type:
        | "provider.status"
        | "provider.catalog_key"
        | "provider.instance"
        | "provider.installation.inspect"
        | "provider.installation.check_updates"
        | "provider.installation.update"
        | "provider.installation.cancel";
    }
  > {
    if (message.type === "provider.status") {
      void (async () => {
        const provider = providers.get(message.providerId);
        if (!provider || !provider.status)
          throw new Error(`Provider has no status capability: ${message.providerId}`);
        const output = ProviderStatusSchema.parse(await provider.status(message.request));
        send({ type: "result", requestId: message.requestId, output });
      })().catch((error) =>
        send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      );
      return true;
    }
    if (message.type === "provider.instance") {
      void runProviderInstanceHook(message).then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      );
      return true;
    }
    if (message.type === "provider.catalog_key") {
      void (async () => {
        const provider = providers.get(message.providerId);
        if (!provider) throw new Error(`Unknown provider: ${message.providerId}`);
        const output = await provider.getCatalogCacheKey?.(message.options);
        if (output !== undefined && typeof output !== "string")
          throw new Error("Invalid catalogue key");
        send({ type: "result", requestId: message.requestId, output });
      })().catch((error) =>
        send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      );
      return true;
    }
    return handleInstallationMessage(message);
  }

  async function runProviderInstanceHook(
    message: Extract<PluginProcessRequest, { type: "provider.instance" }>,
  ): Promise<unknown> {
    const instanceHooks = providers.get(message.providerId)?.instance;
    if (!instanceHooks) throw new Error(`Provider has no instance hooks: ${message.providerId}`);
    const { request } = message;
    switch (request.operation) {
      case "context":
        return instanceContext(instanceHooks, request.input);
      case "resolve":
        return await instanceHooks.resolveInstance?.(request.context);
      case "prepare":
        return await instanceHooks.prepareInstance?.(request.context);
      case "cleanup":
        return await instanceHooks.cleanupInstance?.(request.context, request.resolved);
      case "sign_in_command":
        return await instanceHooks.signInCommand?.(request.context, request.resolved);
    }
  }

  /** The daemon asks for the settings the schema accepts; a rejection is an answer, not a failure. */
  function instanceContext(
    instanceHooks: ProviderInstanceHooks,
    input: Extract<WorkerInstanceRequest, { operation: "context" }>["input"],
  ): WorkerContextResult {
    const context = buildInstanceContext({
      instanceSettings: instanceHooks.instanceSettings,
      settings: input.settings,
      stored: input.stored,
    });
    return "invalid" in context ? { invalid: context.invalid } : context;
  }

  function handleNotificationMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "notification.result" | "notification.error" }
  > {
    if (message.type !== "notification.result" && message.type !== "notification.error") {
      return false;
    }
    const pending = notificationRequests.get(message.requestId);
    if (!pending) return true;
    notificationRequests.delete(message.requestId);
    if (message.type === "notification.result") pending.resolve(message.result);
    else pending.reject(new Error(message.error));
    return true;
  }

  function handleProviderConnectOrSend(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "provider.connect" | "provider.send" | "provider.close" }
  > {
    if (message.type === "provider.connect") {
      void connectProvider(message).catch((error) => {
        if (stopping) return;
        send({
          type: "provider.connect_failed",
          connectionId: message.connectionId,
          error: describeError(error),
        });
      });
      return true;
    }
    if (message.type === "provider.send") {
      void sendProviderInput(message).catch((error) => {
        if (stopping) return;
        send({
          type: "provider.rejected",
          connectionId: message.connectionId,
          acceptanceId: message.acceptanceId,
          error: describeError(error),
        });
      });
      return true;
    }
    if (message.type === "provider.close") {
      void closeProviderConnection(message.connectionId);
      return true;
    }
    return false;
  }

  function rejectInvalidProcessRequest(rawMessage: unknown, errorMessage: string): void {
    const value = rawMessage as { connectionId?: unknown; acceptanceId?: unknown } | null;
    if (value && typeof value.connectionId === "string" && typeof value.acceptanceId === "string") {
      send({
        type: "provider.rejected",
        connectionId: value.connectionId,
        acceptanceId: value.acceptanceId,
        error: `Invalid provider input: ${errorMessage}`,
      });
      void closeProviderConnection(value.connectionId);
      return;
    }
    send({ type: "fatal", error: `Invalid plugin process request: ${errorMessage}` });
    void shutdown();
  }

  function handlePresenceMessage(
    message: PluginProcessRequest,
  ): message is Extract<PluginProcessRequest, { type: "presence.result" }> {
    if (message.type !== "presence.result") return false;
    pendingPresence.get(message.requestId)?.resolve(message.presence);
    pendingPresence.delete(message.requestId);
    return true;
  }

  function dispatchActiveMessage(message: PluginProcessRequest): void {
    if (handleToolMessage(message)) return;
    if (handleProviderQueryMessage(message)) return;
    if (message.type === "usage.fetch" || message.type === "usage.discover") {
      handleUsageRequest(message);
      return;
    }
    if (handleProviderConnectOrSend(message)) return;
    if (message.type === "paseo_frame" || message.type === "paseo_close") return;
    if (isHookMessage(message)) {
      handleHookMessage(message);
      return;
    }
    if (isWorktreeMessage(message)) {
      handleWorktreeMessage(message);
      return;
    }
    if (isTunnelMessage(message)) {
      handleTunnelMessage(message);
      return;
    }
    if (message.type === "access.authenticate" || message.type === "access.authenticate.cancel") {
      handleAccessAuthMessage(message);
      return;
    }
    if (message.type === "invoke") invoke(message);
    else if (message.type === "invoke_forge") handleForgeInvocation(message);
    else if (message.type === "subscribe" || message.type === "unsubscribe") {
      handleSubscriptionMessage(message);
    }
  }

  function handleMessage(rawMessage: unknown): void {
    const parsed = PluginProcessRequestSchema.safeParse(rawMessage);
    if (!parsed.success) {
      rejectInvalidProcessRequest(rawMessage, parsed.error.message);
      return;
    }
    const message = parsed.data;
    // Cleanup may still be waiting on presence, so answers are delivered while stopping too.
    if (handlePresenceMessage(message)) return;
    if (message.type === "initialize") {
      void initialize(message).catch(async (error) => {
        send({ type: "fatal", error: describeError(error) });
        await paseo
          ?.dispose()
          .catch((failure) => console.error("Plugin API cleanup failed", failure));
        await daemonClient?.close().catch(() => undefined);
      });
      return;
    }
    if (message.type === "shutdown") {
      void shutdown();
      return;
    }
    if (handleNotificationMessage(message)) return;
    if (auth.receive(message)) return;
    if (stopping) {
      rejectWhileStopping(message);
      return;
    }
    dispatchActiveMessage(message);
  }

  function invoke(message: Extract<PluginProcessRequest, { type: "invoke" }>): void {
    const registered = handlers.get(message.method);
    if (!registered) {
      send({
        type: "error",
        requestId: message.requestId,
        error: `Unknown RPC method: ${message.method}`,
      });
      return;
    }
    const { account, origin } = toDaemonCaller(message);
    void registered.contract.input
      .parseAsync(message.input)
      .then(async (input) => {
        if (!paseo) throw new Error("Plugin Paseo API is unavailable");
        if (!message.callScopeId) {
          return await registered.handler(input, { paseo, account, origin });
        }
        const scoped = await openScopedPaseo(message.callScopeId);
        try {
          return await registered.handler(input, { paseo: scoped.paseo, account, origin });
        } finally {
          await scoped.dispose();
        }
      })
      .then((output: unknown) => {
        assertPluginWireValue(output, "output");
        return output;
      })
      .then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      );
  }
  channel.onMessage(handleMessage);

  function handleHookMessage(
    message: Extract<PluginProcessRequest, { type: "hook" | "hook.cancel" }>,
  ): void {
    if (message.type === "hook.cancel") {
      hooks.cancel(message.requestId);
      return;
    }
    if (message.type === "hook") {
      if (!paseo) {
        send({
          type: "error",
          requestId: message.requestId,
          error: "Plugin Paseo API is unavailable",
        });
        return;
      }
      void hooks
        .invoke(message.requestId, message.name, message.input, paseo, {
          account: message.account,
          origin: message.origin,
        })
        .then(
          (output) => {
            return send({ type: "result", requestId: message.requestId, output });
          },
          (error) => {
            return send({
              type: "error",
              requestId: message.requestId,
              error: describeError(error),
            });
          },
        );
      return;
    }
  }

  function isHookMessage(
    message: PluginProcessRequest,
  ): message is Extract<PluginProcessRequest, { type: "hook" | "hook.cancel" }> {
    return message.type === "hook" || message.type === "hook.cancel";
  }

  function isWorktreeMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "worktree.create" | "worktree.remove" | "worktree.restore" | "worktree.cancel" }
  > {
    return (
      message.type === "worktree.create" ||
      message.type === "worktree.remove" ||
      message.type === "worktree.restore" ||
      message.type === "worktree.cancel"
    );
  }

  function handleWorktreeMessage(
    message: Extract<
      PluginProcessRequest,
      { type: "worktree.create" | "worktree.remove" | "worktree.restore" | "worktree.cancel" }
    >,
  ): void {
    if (message.type === "worktree.cancel") {
      worktreeRequests.get(message.requestId)?.abort(new Error("Worktree request canceled"));
      return;
    }
    if (!paseo) {
      send({
        type: "error",
        requestId: message.requestId,
        error: "Plugin Paseo API is unavailable",
      });
      return;
    }
    const manager = worktreeManager;
    if (!manager) {
      send({
        type: "error",
        requestId: message.requestId,
        error: "Plugin has no registered worktree manager",
      });
      return;
    }
    const controller = new AbortController();
    worktreeRequests.set(message.requestId, controller);
    const context = {
      paseo,
      signal: controller.signal,
      ...toDaemonCaller(message),
    };
    void (async () => {
      if (message.type === "worktree.create") {
        return (
          (await manager.create(
            structuredClone(message.request) as PluginWorktreeCreateInput,
            context,
          )) ?? null
        );
      }
      if (message.type === "worktree.remove") {
        if (!manager.remove) {
          throw new Error("Plugin worktree manager does not implement remove");
        }
        return (
          (await manager.remove(
            structuredClone(message.request) as PluginWorktreeRemoveRequest,
            context,
          )) ?? null
        );
      }
      if (!manager.restore) {
        throw new Error("Plugin worktree manager does not implement restore");
      }
      return (
        (await manager.restore(
          structuredClone(message.request) as PluginWorktreeRestoreRequest,
          context,
        )) ?? null
      );
    })()
      .then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      )
      .finally(() => worktreeRequests.delete(message.requestId));
  }

  function handleAccessAuthMessage(
    message: Extract<
      PluginProcessRequest,
      { type: "access.authenticate" | "access.authenticate.cancel" }
    >,
  ): void {
    if (message.type === "access.authenticate.cancel") {
      accessAuthRequests.get(message.requestId)?.abort(new Error("Access authentication canceled"));
      return;
    }
    if (!paseo) {
      send({
        type: "error",
        requestId: message.requestId,
        error: "Plugin Paseo API is unavailable",
      });
      return;
    }
    const authenticator = accessAuthenticators.get(message.authenticatorId);
    if (!authenticator) {
      send({
        type: "error",
        requestId: message.requestId,
        error: `Unknown access authenticator: ${message.authenticatorId}`,
      });
      return;
    }
    const controller = new AbortController();
    accessAuthRequests.set(message.requestId, controller);
    Promise.resolve()
      .then(() =>
        authenticator.authenticate(structuredClone(message.connection), {
          paseo: paseo!,
          signal: controller.signal,
        }),
      )
      .then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      )
      .finally(() => accessAuthRequests.delete(message.requestId));
  }

  function isTunnelMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "tunnel.status" | "tunnel.status.cancel" | "tunnel.open" | "tunnel.close" }
  > {
    return (
      message.type === "tunnel.status" ||
      message.type === "tunnel.status.cancel" ||
      message.type === "tunnel.open" ||
      message.type === "tunnel.close"
    );
  }

  function handleTunnelMessage(
    message: Extract<
      PluginProcessRequest,
      { type: "tunnel.status" | "tunnel.status.cancel" | "tunnel.open" | "tunnel.close" }
    >,
  ): void {
    if (message.type === "tunnel.status.cancel") {
      tunnelStatusRequests.get(message.requestId)?.abort(new Error("Tunnel status canceled"));
      return;
    }
    if (message.type === "tunnel.close") {
      const active = activeTunnels.get(message.exposureId);
      if (!active) {
        send({ type: "tunnel.closed", exposureId: message.exposureId });
        return;
      }
      active.abortedByHost = true;
      active.controller.abort(new Error("Tunnel closed"));
      return;
    }
    if (!paseo) {
      if (message.type === "tunnel.status") {
        send({
          type: "error",
          requestId: message.requestId,
          error: "Plugin Paseo API is unavailable",
        });
      } else {
        send({
          type: "tunnel.closed",
          exposureId: message.exposureId,
          error: "Plugin Paseo API is unavailable",
        });
      }
      return;
    }
    const provider = tunnelProviders.get(message.providerId);
    if (!provider) {
      if (message.type === "tunnel.status") {
        send({
          type: "error",
          requestId: message.requestId,
          error: `Unknown tunnel provider: ${message.providerId}`,
        });
      } else {
        send({
          type: "tunnel.closed",
          exposureId: message.exposureId,
          error: `Unknown tunnel provider: ${message.providerId}`,
        });
      }
      return;
    }
    if (message.type === "tunnel.status") {
      const controller = new AbortController();
      tunnelStatusRequests.set(message.requestId, controller);
      void Promise.resolve()
        .then(() => provider.status({ paseo: paseo!, signal: controller.signal }))
        .then((raw) => {
          const parsed = TunnelProviderStatusSchema.parse(jsonTransportValue(raw));
          if (
            parsed.status === "unavailable" &&
            parsed.installUrl !== undefined &&
            !isHttpUrl(parsed.installUrl)
          ) {
            throw new Error(`Tunnel provider ${provider.id} installUrl must be an http(s) URL`);
          }
          send({ type: "result", requestId: message.requestId, output: parsed });
          return undefined;
        })
        .catch((error) => {
          send({ type: "error", requestId: message.requestId, error: describeError(error) });
          return undefined;
        })
        .finally(() => {
          tunnelStatusRequests.delete(message.requestId);
        });
      return;
    }
    if (activeTunnels.has(message.exposureId)) {
      send({
        type: "tunnel.closed",
        exposureId: message.exposureId,
        error: `Duplicate tunnel exposure: ${message.exposureId}`,
      });
      return;
    }
    const controller = new AbortController();
    let settled = false;
    let reportFailure: string | undefined;
    const entry = {
      providerId: provider.id,
      controller,
      abortedByHost: false,
      done: Promise.resolve(),
    };
    const report = (rawEvent: unknown) => {
      if (settled) return;
      try {
        const parsed = safeParseSkippingUnknownVariants(
          TunnelEventSchema,
          jsonTransportValue(rawEvent),
        );
        if (!parsed.success) {
          if (parsed.unknownVariant) {
            console.warn(
              `[Plugins] Tunnel provider ${provider.id} emitted unsupported event variant; ignoring`,
            );
            return;
          }
          throw parsed.error;
        }
        const event = parsed.data;
        if (event.type === "ready" && !isHttpUrl(event.url)) {
          throw new Error(`Tunnel provider ${provider.id} reported invalid URL: ${event.url}`);
        }
        send({ type: "tunnel.event", exposureId: message.exposureId, event });
      } catch (error) {
        reportFailure = describeError(error);
        controller.abort(error);
      }
    };
    const done = Promise.resolve()
      .then(() =>
        provider.open(structuredClone(message.target), {
          paseo: paseo!,
          signal: controller.signal,
          report,
        }),
      )
      .then(
        () => {
          settled = true;
          activeTunnels.delete(message.exposureId);
          send({
            type: "tunnel.closed",
            exposureId: message.exposureId,
            ...(reportFailure ? { error: reportFailure } : {}),
          });
          return undefined;
        },
        (error) => {
          settled = true;
          activeTunnels.delete(message.exposureId);
          const failure = reportFailure ?? (entry.abortedByHost ? undefined : describeError(error));
          send({
            type: "tunnel.closed",
            exposureId: message.exposureId,
            ...(failure ? { error: failure } : {}),
          });
          return undefined;
        },
      );
    entry.done = done;
    activeTunnels.set(message.exposureId, entry);
  }
  return { shutdown };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let worker: ReturnType<typeof createPluginWorker> | null = null;
  let closedByShutdown = false;
  const handlers = new Set<(message: PluginProcessRequest) => void>();
  const channel: PluginWorkerChannel = {
    send(message, callback) {
      if (callback) process.send?.(message, () => callback());
      else process.send?.(message);
    },
    onMessage(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    disconnect() {
      closedByShutdown = true;
      process.disconnect();
    },
  };
  // The daemon worker owns this process through the IPC channel. When the channel closes without
  // this process closing it (the worker crashed or was killed), nothing can reach the plugin any
  // more, so exit instead of running on as an orphan. A normal shutdown closes the channel itself
  // and lets work still in flight finish.
  process.once("disconnect", () => {
    if (!closedByShutdown) process.exit(0);
  });
  process.on("message", (raw) => {
    const parsed = PluginProcessRequestSchema.safeParse(raw);
    if (!worker && parsed.success && parsed.data.type === "initialize") {
      try {
        initializeEnvironmentProxy();
        worker = createPluginWorker({ channel, contribute: evaluateBundle(parsed.data.bundle) });
      } catch (error) {
        channel.send({ type: "fatal", error: describeError(error) });
        return;
      }
    }
    if (worker) for (const handler of handlers) handler(raw as PluginProcessRequest);
  });
}
