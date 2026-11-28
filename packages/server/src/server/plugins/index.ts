import type { PluginSessionsRuntime } from "./agent-tools.js";
import type { PluginLifecycle } from "./lifecycle/index.js";
import path from "node:path";
import { stat, rm } from "node:fs/promises";
import type pino from "pino";
import type { ProviderInstallation, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { ForgeDefinition } from "@getpaseo/protocol/forge-manifest";
import { normalizeHost } from "@getpaseo/protocol/git-remote";
import {
  PluginIdSchema,
  type PluginLogEntry,
  type PluginListItem,
  type PluginSource,
  type PluginSourceStatusItem,
  type PluginSourceUpdateItem,
  type PluginUpdateSelection,
  type PluginUpdateProposal,
  type PluginUpdatePreview,
  type PluginUpdateResult,
} from "@getpaseo/protocol/messages";
import { parsePluginSourceReference } from "@getpaseo/protocol/plugin-source-reference";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import type {
  PluginForgeServerProviderDescriptor,
  PluginForgeServiceMethod,
} from "@getpaseo/plugin/server";
import type { DaemonConfigStore } from "../daemon-config-store.js";
import { type ManagedPluginCandidate, ManagedPluginSources } from "./managed-source.js";
import { createDefaultForgeRegistry, type ForgeRegistry } from "../../services/forge-registry.js";
import { readPluginManifest } from "./manifest.js";
import { expandTilde } from "../../utils/path.js";
import { runPluginBuild } from "./preparation.js";
import { createPluginForgeServiceProxy } from "./forge-service-proxy.js";
import { PluginRuntime, type PluginWorktreeManagerRuntime } from "./runtime.js";
import type { PluginRuntimeSubscription } from "./runtime-subscription.js";
import { BuiltinPluginLoader, type BuiltinPlugin } from "./builtin/index.js";
import type {
  PluginProviderInstallationMetadata,
  PluginProviderMetadata,
  PluginTunnelProviderMetadata,
  PluginUsageSourceMetadata,
} from "./plugin-process-protocol.js";
import type { RegisteredTunnelProvider, TunnelManager } from "../tunnels/index.js";
import { readPluginProviderIcon } from "./provider-icon.js";
import {
  type AgentUsageLookup,
  type ListUsageReportsOptions,
  type UsageObservation,
  UsageSourceRegistry,
} from "./usage-sources/index.js";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";

const BUILTIN_PROVIDER_ID_SET: ReadonlySet<string> = new Set(BUILTIN_PROVIDER_IDS);

interface PluginRuntimePort {
  sessionAttachments?: PluginRuntime["sessionAttachments"];
  isToolPluginAvailable?: PluginRuntime["isToolPluginAvailable"];
  callTool?: PluginRuntime["callTool"];
  emit?: PluginLifecycle["emit"];
  drainEvents?: PluginRuntime["drainEvents"];
  before?: PluginLifecycle["before"];
  wait?: PluginLifecycle["wait"];
  hasWorktreeManager?: PluginWorktreeManagerRuntime["hasWorktreeManager"];
  createWorktree?: PluginWorktreeManagerRuntime["createWorktree"];
  removeWorktree?: PluginWorktreeManagerRuntime["removeWorktree"];
  restoreWorktree?: PluginWorktreeManagerRuntime["restoreWorktree"];
  catalog: PluginRuntime["catalog"];
  forgeProviders?(pluginId: string): readonly PluginForgeServerProviderDescriptor[];
  invoke(pluginId: string, method: string, input: unknown): Promise<unknown>;
  startSubscription: PluginRuntime["startSubscription"];
  invokeForge?(
    pluginId: string,
    providerId: string,
    method: PluginForgeServiceMethod | "probeHost",
    input: unknown,
  ): Promise<unknown>;
  getLogs(pluginId: string): PluginLogEntry[];
  clearLogs(pluginId: string): void;
  getProviderRegistrations?(pluginId: string): readonly PluginProviderMetadata[];
  getUsageSourceRegistrations(pluginId: string): readonly PluginUsageSourceMetadata[];
  getTunnelProviderRegistrations?(pluginId: string): readonly PluginTunnelProviderMetadata[];
  getTunnelProviderStatus?: PluginRuntime["getTunnelProviderStatus"];
  openTunnel?: PluginRuntime["openTunnel"];
  fetchUsage: PluginRuntime["fetchUsage"];
  discoverUsage: PluginRuntime["discoverUsage"];
  connectProvider: PluginRuntime["connectProvider"];
  getProviderCatalogCacheKey?: PluginRuntime["getProviderCatalogCacheKey"];
  getProviderStatus?: PluginRuntime["getProviderStatus"];
  inspectProviderInstallation?: PluginRuntime["inspectProviderInstallation"];
  checkProviderUpdates?: PluginRuntime["checkProviderUpdates"];
  updateProvider?: PluginRuntime["updateProvider"];
  validatePlugin?(path: string): Promise<void>;
  startPlugin(pluginId: string, path: string, canPublish: () => boolean): Promise<void>;
  startBuiltinPlugin?(plugin: BuiltinPlugin): Promise<void>;
  stopPluginById(pluginId: string, tunnelCleanup?: Promise<void>): Promise<boolean>;
  stopAll(): Promise<void>;
  subscribe(listener: (pluginId: string, error?: string) => void): () => void;
  bindPaseoSessionHost(sessionHost: Parameters<PluginRuntime["bindPaseoSessionHost"]>[0]): void;
}

interface PluginServiceDependencies {
  usageAgents?: AgentUsageLookup;
  tunnelManager?: TunnelManager;
  settingsDirectory?: string;
  runtime?: PluginRuntimePort;
  managedSources?: ManagedPluginSources;
  builtinPlugins?: BuiltinPluginLoader;
  forgeRegistry?: ForgeRegistry;
}

function resolvePluginStatus(input: {
  enabled: boolean;
  globallyEnabled: boolean;
  running: boolean;
}): PluginListItem["status"] {
  if (!input.enabled || !input.globallyEnabled) return "disabled";
  return input.running ? "running" : "failed";
}

function toForgeDefinition(
  definition: PluginForgeServerProviderDescriptor["definition"],
): ForgeDefinition {
  return {
    id: definition.id,
    displayName: definition.displayName,
    changeRequestAbbrev: definition.changeRequestAbbrev,
    changeRequestNoun: definition.changeRequestNoun,
    changeRequestNumberPrefix: definition.changeRequestNumberPrefix,
    issueNumberPrefix: definition.issueNumberPrefix,
    iconKind: "git",
    signIn: definition.signIn ? { ...definition.signIn } : null,
    ...(definition.cloudHosts ? { cloudHosts: [...definition.cloudHosts] } : {}),
  };
}

export class PluginService {
  private readonly runtime: PluginRuntimePort;
  private readonly managedSources: ManagedPluginSources | null;
  private readonly builtinPluginIds: ReadonlySet<string>;
  private readonly builtinPlugins: BuiltinPluginLoader;
  private readonly logger: pino.Logger;
  private readonly errors = new Map<string, string>();
  /**
   * Restarts in progress. A restart stops the plugin before its replacement starts; a session refresh waits for it,
   * so the gap never reads as the plugin's removal. A restart that fails to start reads as one.
   */
  private readonly restarts = new Set<Promise<void>>();
  private readonly forgeRegistry: ForgeRegistry;
  private readonly forgeProviderUnregisters = new Map<string, Array<() => void>>();
  private readonly listeners = new Set<(pluginId: string) => void>();
  private readonly providers = new Map<string, ProviderRegistration>();
  private readonly usageSources: UsageSourceRegistry;
  private readonly usageSourceIdsByPlugin = new Map<string, string[]>();
  private readonly tunnelManager: TunnelManager | null;
  private readonly tunnelProviderIdsByPlugin = new Map<string, string[]>();
  private readonly providerIdsByPlugin = new Map<string, readonly string[]>();
  private readonly providerListeners = new Set<() => void>();
  private lifecycle = Promise.resolve();
  private globalStartsBlocked = true;
  private readonly pendingOperations = new Map<
    string,
    { kind: "disable" | "remove"; completion: Promise<void> }
  >();
  private started = false;
  private readonly settingsListeners = new Set<(pluginId: string, settingsId: string) => void>();

  constructor(
    logger: pino.Logger,
    private readonly configStore: DaemonConfigStore,
    private readonly daemonVersion: string,
    private readonly dependencies: PluginServiceDependencies = {},
  ) {
    this.logger = logger.child({ module: "plugin-service" });
    this.usageSources = new UsageSourceRegistry(
      Date.now,
      300_000,
      this.logger,
      dependencies.usageAgents,
    );
    this.tunnelManager = dependencies.tunnelManager ?? null;
    this.runtime =
      dependencies.runtime ??
      new PluginRuntime(logger, daemonVersion, {
        settingsDirectory: dependencies.settingsDirectory,
        onSettingsChanged: (pluginId, settingsId) => {
          for (const listener of this.settingsListeners) listener(pluginId, settingsId);
        },
        onTunnelProvidersChanged: (pluginId) => {
          void this.syncTunnelProviders(pluginId).catch((error) => {
            this.logger.warn(
              { err: error, pluginId },
              "Failed to synchronize plugin tunnel providers",
            );
          });
        },
      });
    this.managedSources = dependencies.managedSources ?? null;
    this.builtinPlugins = dependencies.builtinPlugins ?? new BuiltinPluginLoader(undefined, []);
    this.builtinPluginIds = this.builtinPlugins.ids;
    this.forgeRegistry = dependencies.forgeRegistry ?? createDefaultForgeRegistry();
    this.runtime.subscribe((pluginId, error) => {
      this.removeProviderRegistrations(pluginId);
      this.removeUsageSources(pluginId);
      void this.removeTunnelProviders(pluginId);
      this.unregisterPluginForgeProviders(pluginId);
      if (error) this.errors.set(pluginId, error);
      this.notify(pluginId);
    });
  }

  readonly emit: PluginLifecycle["emit"] = (name, event) => {
    this.runtime.emit?.(name, event);
  };

  readonly openSession: PluginSessionsRuntime["openSession"] = async (request) => {
    if (this.runtime.sessionAttachments) return this.runtime.sessionAttachments.open(request);
    return { ...request, tools: [], mcpServers: {}, mcpServerOwners: {} };
  };

  readonly sessionLaunched: PluginSessionsRuntime["sessionLaunched"] = (agentId) => {
    this.runtime.sessionAttachments?.launched(agentId);
  };

  readonly sessionLaunchFailed: PluginSessionsRuntime["sessionLaunchFailed"] = (agentId) => {
    this.runtime.sessionAttachments?.launchFailed(agentId);
  };

  readonly refreshSession: PluginSessionsRuntime["refreshSession"] = async (agentId, options) => {
    while (this.restarts.size > 0) await Promise.all(this.restarts);
    return (await this.runtime.sessionAttachments?.refresh(agentId, options)) ?? { stale: false };
  };

  readonly sessionTools: PluginSessionsRuntime["sessionTools"] = (agentId) => {
    return this.runtime.sessionAttachments?.tools(agentId) ?? [];
  };

  readonly closeSession: PluginSessionsRuntime["closeSession"] = (agentId) => {
    this.runtime.sessionAttachments?.close(agentId);
  };

  readonly callTool: PluginSessionsRuntime["callTool"] = async (
    pluginId,
    pluginInstanceId,
    agent,
    name,
    input,
    signal,
  ) => {
    if (!this.runtime.isToolPluginAvailable?.(pluginId, pluginInstanceId) || !this.runtime.callTool)
      return { isError: true, text: `Plugin is not available: ${pluginId}` };
    return this.runtime.callTool(pluginId, pluginInstanceId, agent, name, input, signal);
  };

  readonly wait: PluginLifecycle["wait"] = async (name, payload) => {
    await this.runtime.wait?.(name, payload);
  };

  async drainEvents(): Promise<void> {
    await this.runtime.drainEvents?.();
  }

  readonly before: PluginLifecycle["before"] = async (name, request) => {
    if (this.runtime.before) {
      return this.runtime.before(name, request);
    }
    return request;
  };

  readonly hasWorktreeManager: PluginWorktreeManagerRuntime["hasWorktreeManager"] = (options) => {
    return this.runtime.hasWorktreeManager?.(options) ?? false;
  };

  readonly createWorktree: PluginWorktreeManagerRuntime["createWorktree"] = async (
    request,
    options,
  ) => {
    return (await this.runtime.createWorktree?.(request, options)) ?? null;
  };

  readonly removeWorktree: PluginWorktreeManagerRuntime["removeWorktree"] = async (
    request,
    options,
  ) => {
    return (await this.runtime.removeWorktree?.(request, options)) ?? null;
  };

  readonly restoreWorktree: PluginWorktreeManagerRuntime["restoreWorktree"] = async (
    request,
    options,
  ) => {
    return (await this.runtime.restoreWorktree?.(request, options)) ?? null;
  };

  subscribeSettings(listener: (pluginId: string, settingsId: string) => void): () => void {
    this.settingsListeners.add(listener);
    return () => this.settingsListeners.delete(listener);
  }

  subscribe(listener: (pluginId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  bindPaseoSessionHost(sessionHost: Parameters<PluginRuntime["bindPaseoSessionHost"]>[0]): void {
    this.runtime.bindPaseoSessionHost(sessionHost);
  }

  getProviderRegistrations(): readonly ProviderRegistration[] {
    return [...this.providers.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  listUsageReports(options?: ListUsageReportsOptions) {
    return this.usageSources.listReports(options);
  }

  listLegacyUsage() {
    return this.usageSources.listLegacyUsage();
  }

  subscribeUsageReports(listener: (entry: UsageReportEntry) => void): () => void {
    return this.usageSources.subscribe(listener);
  }

  /** Merges usage an agent observed into its account's report; see UsageSourceRegistry. */
  observeUsage(agentId: string, observation: UsageObservation): void {
    void this.usageSources.observeUsage(agentId, observation).catch((error) => {
      this.logger.warn({ err: error, agentId }, "Failed to apply observed usage");
    });
  }

  subscribeProviderRegistrations(listener: () => void): () => void {
    this.providerListeners.add(listener);
    return () => this.providerListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const config = this.configStore.get();
    this.globalStartsBlocked = config.pluginsEnabled !== true;
    await this.builtinPlugins.load(async (plugin) => {
      try {
        await this.runtime.startBuiltinPlugin?.(plugin);
        await this.publishProviderRegistrations(plugin.id, plugin.directory);
        this.publishUsageSources(plugin.id);
        this.publishTunnelProviders(plugin.id);
      } catch (error) {
        this.logger.error({ err: error, pluginId: plugin.id }, "Failed to start built-in plugin");
      }
    });
    if (config.pluginsEnabled === true) {
      let earlierPublished: Promise<unknown> = Promise.resolve();
      await Promise.all(
        Object.entries(config.plugins ?? {})
          .filter(([, source]) => source.enabled !== false)
          .map(async ([pluginId]) => {
            const publishTurn = earlierPublished;
            const starting = this.startConfigured(pluginId, publishTurn);
            earlierPublished = Promise.all([publishTurn, starting]);
            await starting;
            this.notify(pluginId);
          }),
      );
    }
    this.configStore.onFieldChange("pluginsEnabled", (value) => {
      this.handleGlobalSwitch(value === true);
    });
  }

  async listPlugins(): Promise<PluginListItem[]> {
    const config = this.configStore.get();
    const running = new Set(this.runtime.catalog().map((plugin) => plugin.id));
    const plugins = await Promise.all(
      Object.entries(config.plugins ?? {}).map(async ([id, source]) => {
        const enabled = source.enabled !== false;
        const item: PluginListItem = {
          id,
          path: source.path,
          enabled,
          status: resolvePluginStatus({
            enabled,
            globallyEnabled: config.pluginsEnabled === true,
            running: running.has(id),
          }),
        };
        const manifest = await readPluginManifest(path.resolve(source.path)).catch(() => null);
        if (manifest) {
          item.name = manifest.name;
          item.description = manifest.description;
          item.icon = manifest.icon;
          item.media = manifest.media;
        }
        item.installation = await this.managedSources
          ?.describe(id, source.path)
          .catch(() => undefined);
        if (!this.managedSources)
          item.installation = { identity: { kind: "directory", path: path.resolve(source.path) } };
        if (item.installation?.identity.kind === "git") {
          item.source = "git";
          item.remote = item.installation.identity.remote;
          item.commit = item.installation.currentRevision;
        }
        const error = this.errors.get(id);
        if (error && item.status === "failed") item.error = error;
        return item;
      }),
    );
    return plugins.sort((left, right) => left.id.localeCompare(right.id));
  }

  getLogs(pluginId: string): PluginLogEntry[] {
    if (!this.builtinPluginIds.has(pluginId)) {
      this.requireSource(pluginId);
    }
    return this.runtime.getLogs(pluginId);
  }

  catalog(): ReturnType<PluginRuntime["catalog"]> {
    return this.runtime.catalog();
  }

  async installDirectory(input: { path: string; id?: string }): Promise<PluginListItem> {
    return this.enqueue(async () => {
      const directory = path.resolve(input.path);
      const manifest = await readPluginManifest(directory);
      assertPluginCompatibility({ ...manifest, version: this.daemonVersion, runtime: "daemon" });
      const pluginId = PluginIdSchema.parse(input.id ?? manifest.id);
      if (this.builtinPluginIds.has(pluginId)) {
        throw new Error(`Plugin ID "${pluginId}" is reserved for a built-in plugin`);
      }
      if (this.configStore.get().plugins?.[pluginId]) {
        throw new Error(
          `Plugin ID "${pluginId}" is already configured; choose another ID with --id`,
        );
      }
      await this.patchSource(pluginId, { source: "directory", path: directory, enabled: true });
      if (this.canPublish(pluginId)) await this.startConfigured(pluginId);
      this.notify(pluginId);
      const installed = await this.requireItem(pluginId);
      if (installed.status === "failed") {
        throw new Error(installed.error ?? `Plugin failed to start: ${pluginId}`);
      }
      return installed;
    });
  }

  async inspectDirectory(configuredPath: string): Promise<{ id: string }> {
    return readPluginManifest(path.resolve(configuredPath));
  }

  async installSource(input: {
    source: string;
    id?: string;
    ref?: string;
  }): Promise<PluginListItem> {
    if (input.id && this.builtinPluginIds.has(input.id)) {
      throw new Error(`Plugin ID "${input.id}" is reserved for a built-in plugin`);
    }
    const reference = parsePluginSourceReference(input.source);
    if (reference.kind === "directory") {
      const directory = path.resolve(expandTilde(reference.source));
      const info = await stat(directory).catch(() => null);
      if (!info?.isDirectory()) throw new Error(`Plugin directory does not exist: ${directory}`);
      if (input.ref) throw new Error("Plugin --ref is only valid for Git sources");
      const pluginDirectory = resolveLocalPluginPath(directory, reference.pluginPath);
      return this.installDirectory({ path: pluginDirectory, id: input.id });
    }
    const managedSources = this.requireManagedSources();
    return this.enqueue(async () => {
      let candidate = await managedSources.prepareInstall({
        ...input,
        source: reference.source,
        pluginPath: reference.pluginPath,
      });
      let pluginId: string;
      try {
        await this.checkRequirements(candidate.directory);
        pluginId = PluginIdSchema.parse(input.id ?? candidate.defaultId);
        if (this.builtinPluginIds.has(pluginId)) {
          throw new Error(`Plugin ID "${pluginId}" is reserved for a built-in plugin`);
        }
        if (this.configStore.get().plugins?.[pluginId]) {
          throw new Error(
            `Plugin ID "${pluginId}" is already configured; choose another ID with --id`,
          );
        }
        await runPluginBuild(candidate.directory, candidate.build, this.logger);
        candidate = await managedSources.place(pluginId, candidate);
        await this.validateCandidate(candidate);
        await managedSources.verifyCandidate(pluginId, candidate);
      } catch (error) {
        await managedSources.discard(candidate);
        throw error;
      }
      await this.patchSource(pluginId, {
        source: "directory",
        path: candidate.directory,
        enabled: true,
      });
      try {
        if (this.canPublish(pluginId)) await this.startExplicit(pluginId, candidate.directory);
        managedSources.commit(pluginId, candidate.record);
      } catch (error) {
        await this.stopPlugin(pluginId);
        await this.removeSource(pluginId);
        await managedSources.discard(candidate);
        this.errors.delete(pluginId);
        this.notify(pluginId);
        throw error;
      }
      this.notify(pluginId);
      return this.requireItem(pluginId);
    });
  }

  /** Reads the default registry's directory. Not queued: it touches no local state. */
  listRegistry() {
    return this.requireManagedSources().listRegistry();
  }

  getRegistryPlugin(id: string) {
    return this.requireManagedSources().getRegistryPlugin(id);
  }

  async statusSources(pluginId?: string): Promise<PluginSourceStatusItem[]> {
    return this.enqueue(async () => {
      const sources = this.configStore.get().plugins ?? {};
      const selected = pluginId
        ? [[pluginId, this.requireSource(pluginId)] as const]
        : Object.entries(sources);
      const managedSources = this.requireManagedSources();
      const statuses: PluginSourceStatusItem[] = [];
      for (const [id, source] of selected) {
        statuses.push(await managedSources.status(id, source.path));
      }
      return statuses.sort((left, right) => left.id.localeCompare(right.id));
    });
  }

  // COMPAT(plugin-immediate-update): added in v0.8.0; remove after 2027-03-16 when clients use reviewed targets.
  async updateSources(_pluginId?: string): Promise<PluginSourceUpdateItem[]> {
    throw new Error("Update the client to review plugin updates before applying them.");
  }

  async previewUpdates(input: {
    pluginId?: string;
    target?: PluginUpdateSelection;
  }): Promise<PluginUpdatePreview[]> {
    if (input.target && !input.pluginId)
      throw new Error("An explicit update target requires one plugin ID");
    const sources = this.configStore.get().plugins ?? {};
    const ids = input.pluginId ? [input.pluginId] : Object.keys(sources).sort();
    return Promise.all(
      ids.map(async (id) => {
        try {
          return await this.requireManagedSources().preview(
            id,
            this.requireSource(id).path,
            input.target,
          );
        } catch (error) {
          return {
            id,
            outcome: "error" as const,
            links: [],
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  }

  async applyUpdates(proposals: PluginUpdateProposal[]): Promise<PluginUpdateResult[]> {
    return this.enqueue(async () => {
      const results: PluginUpdateResult[] = [];
      for (const proposal of proposals) {
        try {
          results.push(await this.updateSource(proposal));
        } catch (error) {
          results.push({
            id: proposal.id,
            outcome: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return results;
    });
  }

  async reloadPlugin(pluginId: string): Promise<PluginListItem> {
    return this.enqueue(async () => {
      const source = this.requireEnabledSource(pluginId);
      if (this.configStore.get().pluginsEnabled !== true) {
        throw new Error("Plugins are globally disabled");
      }
      this.errors.delete(pluginId);
      await this.restart(async () => {
        const stopping = this.stopPlugin(pluginId);
        this.notify(pluginId);
        await stopping;
        await this.startExplicit(pluginId, source.path);
      });
      this.notify(pluginId);
      return this.requireItem(pluginId);
    });
  }

  async enablePlugin(pluginId: string): Promise<PluginListItem> {
    await this.patchSource(pluginId, (source) => ({ ...source, enabled: true }));
    this.errors.delete(pluginId);
    return this.enqueue(async () => {
      // Cancellation persistence uses the store queue, so it never waits behind a blocked start.
      await this.pendingOperations.get(pluginId)?.completion.catch(() => {});
      const current = this.requireSource(pluginId);
      if (current.enabled !== false && this.configStore.get().pluginsEnabled === true) {
        await this.startExplicit(pluginId, current.path);
      }
      this.notify(pluginId);
      return this.requireItem(pluginId);
    });
  }

  async disablePlugin(pluginId: string): Promise<PluginListItem> {
    const operation = {
      kind: "disable",
      completion: this.patchSource(pluginId, (source) => ({ ...source, enabled: false })),
    } as const;
    this.pendingOperations.set(pluginId, operation);
    try {
      await operation.completion;
    } finally {
      if (this.pendingOperations.get(pluginId) === operation)
        this.pendingOperations.delete(pluginId);
    }
    this.errors.delete(pluginId);
    const stopping = this.stopPlugin(pluginId);
    this.notify(pluginId);
    return this.enqueue(async () => {
      await stopping;
      return this.requireItem(pluginId);
    });
  }

  async removePlugin(pluginId: string): Promise<void> {
    this.requireSource(pluginId);
    const operation = { kind: "remove", completion: this.removeSource(pluginId) } as const;
    this.pendingOperations.set(pluginId, operation);
    try {
      await operation.completion;
    } finally {
      if (this.pendingOperations.get(pluginId) === operation)
        this.pendingOperations.delete(pluginId);
    }
    const stopping = this.stopPlugin(pluginId);
    this.errors.delete(pluginId);
    this.notify(pluginId);
    await this.enqueue(async () => {
      await stopping;
      this.runtime.clearLogs(pluginId);
      this.errors.delete(pluginId);
      this.notify(pluginId);
      await this.managedSources?.remove(pluginId);
      if (this.dependencies.settingsDirectory)
        await rm(path.join(this.dependencies.settingsDirectory, pluginId), {
          recursive: true,
          force: true,
        });
    });
  }

  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown> {
    return this.runtime.invoke(pluginId, method, input);
  }

  subscribePluginRpc(pluginId: string, method: string, input: unknown): PluginRuntimeSubscription {
    return this.runtime.startSubscription(pluginId, method, input);
  }

  async stopAllPlugins(): Promise<void> {
    this.globalStartsBlocked = true;
    const stopping = this.stopAll();
    await this.enqueue(async () => {
      await stopping;
      await this.stopAll();
    });
  }

  private handleGlobalSwitch(enabled: boolean): void {
    if (!enabled) {
      this.globalStartsBlocked = true;
      const stopping = this.stopConfiguredPlugins();
      for (const id of Object.keys(this.configStore.get().plugins ?? {})) this.notify(id);
      void this.enqueue(async () => {
        await stopping;
      }).catch((error) => this.logger.error({ err: error }, "Failed to disable plugins"));
      return;
    }
    void this.enqueue(async () => {
      this.globalStartsBlocked = false;
      for (const [pluginId, source] of Object.entries(this.configStore.get().plugins ?? {})) {
        if (source.enabled !== false) await this.startConfigured(pluginId);
        this.notify(pluginId);
      }
    }).catch((error) => this.logger.error({ err: error }, "Failed to enable plugins"));
  }

  private async startConfigured(pluginId: string, publishTurn?: Promise<unknown>): Promise<void> {
    const source = this.configStore.get().plugins?.[pluginId];
    if (!source || source.enabled === false || !this.canPublish(pluginId)) return;
    this.errors.delete(pluginId);
    try {
      await this.startPlugin(pluginId, source.path, publishTurn);
    } catch (error) {
      if (this.canPublish(pluginId)) this.recordFailure(pluginId, error);
    }
  }

  private async startExplicit(pluginId: string, sourcePath: string): Promise<void> {
    try {
      await this.startPlugin(pluginId, sourcePath);
    } catch (error) {
      if (this.canPublish(pluginId)) {
        this.recordFailure(pluginId, error);
        this.notify(pluginId);
      }
      throw error;
    }
  }

  private canPublish(pluginId: string): boolean {
    const config = this.configStore.get();
    return (
      !this.pendingOperations.has(pluginId) &&
      !this.globalStartsBlocked &&
      config.pluginsEnabled === true &&
      config.plugins?.[pluginId]?.enabled !== false &&
      config.plugins?.[pluginId] !== undefined
    );
  }

  private async startPlugin(
    pluginId: string,
    sourcePath: string,
    publishTurn?: Promise<unknown>,
  ): Promise<void> {
    await this.runtime.startPlugin(pluginId, sourcePath, () => this.canPublish(pluginId));
    await publishTurn;
    try {
      await this.publishProviderRegistrations(pluginId, sourcePath);
      this.publishUsageSources(pluginId);
      this.publishTunnelProviders(pluginId);
      this.registerPluginForgeProviders(pluginId);
    } catch (error) {
      try {
        this.removeProviderRegistrations(pluginId);
        this.removeUsageSources(pluginId);
        await this.removeTunnelProviders(pluginId);
        this.unregisterPluginForgeProviders(pluginId);
      } finally {
        await this.runtime.stopPluginById(pluginId);
      }
      throw error;
    }
  }

  private async stopPlugin(pluginId: string): Promise<boolean> {
    this.removeProviderRegistrations(pluginId);
    this.removeUsageSources(pluginId);
    this.unregisterPluginForgeProviders(pluginId);
    return this.runtime.stopPluginById(pluginId, this.removeTunnelProviders(pluginId));
  }

  private async stopConfiguredPlugins(): Promise<void> {
    const stopping = Object.keys(this.configStore.get().plugins ?? {}).map((id) =>
      this.stopPlugin(id),
    );
    await Promise.all(stopping);
  }

  private async stopAll(): Promise<void> {
    for (const pluginId of this.providerIdsByPlugin.keys()) {
      this.removeProviderRegistrations(pluginId);
    }
    for (const pluginId of this.usageSourceIdsByPlugin.keys()) this.removeUsageSources(pluginId);
    await Promise.all(
      [...this.tunnelProviderIdsByPlugin.keys()].map((pluginId) =>
        this.removeTunnelProviders(pluginId),
      ),
    );
    this.unregisterAllForgeProviders();
    await this.runtime.stopAll();
  }

  private buildTunnelProviders(pluginId: string): RegisteredTunnelProvider[] {
    const metadata = this.runtime.getTunnelProviderRegistrations?.(pluginId) ?? [];
    return metadata.map((provider) => {
      const entry: RegisteredTunnelProvider = {
        id: provider.id,
        pluginId,
        label: provider.label,
        description: provider.description,
        docsUrl: provider.docsUrl,
        status: (options) => {
          if (!this.runtime.getTunnelProviderStatus) {
            throw new Error("Plugin runtime cannot query tunnel provider status");
          }
          return this.runtime.getTunnelProviderStatus(pluginId, provider.id, options);
        },
        open: (exposureId, target, callbacks) => {
          if (!this.runtime.openTunnel) {
            throw new Error("Plugin runtime cannot open tunnels");
          }
          return this.runtime.openTunnel(pluginId, provider.id, exposureId, target, callbacks);
        },
      };
      return entry;
    });
  }

  private publishTunnelProviders(pluginId: string): void {
    if (!this.tunnelManager) return;
    const providers = this.buildTunnelProviders(pluginId);
    const registered: string[] = [];
    try {
      for (const provider of providers) {
        this.tunnelManager.registerProvider(provider);
        registered.push(provider.id);
      }
    } catch (error) {
      for (const id of registered) {
        void this.tunnelManager.unregisterProvider(id);
      }
      throw error;
    }
    if (registered.length > 0) {
      this.tunnelProviderIdsByPlugin.set(pluginId, registered);
    }
  }

  private async syncTunnelProviders(pluginId: string): Promise<void> {
    if (!this.tunnelManager) return;
    const providers = this.buildTunnelProviders(pluginId);
    await this.tunnelManager.syncPluginProviders(pluginId, providers);
    if (providers.length > 0) {
      this.tunnelProviderIdsByPlugin.set(
        pluginId,
        providers.map((provider) => provider.id),
      );
    } else {
      this.tunnelProviderIdsByPlugin.delete(pluginId);
    }
  }

  private async removeTunnelProviders(pluginId: string): Promise<void> {
    this.tunnelProviderIdsByPlugin.delete(pluginId);
    if (!this.tunnelManager) return;
    await this.tunnelManager.unregisterPlugin(pluginId);
  }

  private publishUsageSources(pluginId: string): void {
    const metadata = this.runtime.getUsageSourceRegistrations(pluginId);
    const registered: string[] = [];
    try {
      for (const source of metadata) {
        const isBuiltinProviderSource =
          source.provider !== undefined && BUILTIN_PROVIDER_ID_SET.has(source.provider);
        if (
          source.provider &&
          !isBuiltinProviderSource &&
          !this.runtime
            .getProviderRegistrations?.(pluginId)
            .some((provider) => provider.id === source.provider)
        ) {
          throw new Error(
            `Usage source ${source.id} references a provider outside plugin ${pluginId}`,
          );
        }
        this.usageSources.register({
          id: source.id,
          label: source.label,
          icon: source.icon,
          providers: source.providers ?? (source.provider ? [source.provider] : undefined),
          discover: async (scope) => {
            const launch =
              scope.kind === "global" && source.provider
                ? await this.dependencies.usageAgents?.resolveLaunch?.(source.provider)
                : undefined;
            const scoped =
              scope.kind === "session" && source.provider !== scope.provider
                ? {
                    kind: "session" as const,
                    provider: scope.provider,
                    model: scope.model,
                    env: scope.env,
                  }
                : scope;
            const result = await this.runtime.discoverUsage(
              pluginId,
              source.id,
              scoped.kind === "global" && launch ? { ...scoped, launch } : scoped,
            );
            if (!Array.isArray(result))
              throw new Error(`Invalid usage discovery from ${source.id}`);
            return result;
          },
          fetch: (input) => {
            return this.runtime.fetchUsage(pluginId, source.id, input);
          },
        });
        registered.push(source.id);
      }
    } catch (error) {
      for (const id of registered) this.usageSources.unregister(id);
      throw error;
    }
    this.usageSourceIdsByPlugin.set(pluginId, registered);
  }

  private removeUsageSources(pluginId: string): void {
    for (const id of this.usageSourceIdsByPlugin.get(pluginId) ?? [])
      this.usageSources.unregister(id);
    this.usageSourceIdsByPlugin.delete(pluginId);
  }

  private async publishProviderRegistrations(
    pluginId: string,
    pluginDirectory: string,
  ): Promise<void> {
    const metadata = this.runtime.getProviderRegistrations?.(pluginId) ?? [];
    for (const provider of metadata) {
      if (BUILTIN_PROVIDER_ID_SET.has(provider.id)) {
        throw new Error(`Plugin ${pluginId} cannot register builtin provider ID "${provider.id}"`);
      }
      if (this.providers.has(provider.id)) {
        throw new Error(`Plugin ${pluginId} cannot register provider ID "${provider.id}" twice`);
      }
    }
    const registrations = await Promise.all(
      metadata.map(
        async (provider): Promise<ProviderRegistration> => ({
          id: provider.id,
          label: provider.label,
          description: provider.description,
          docsUrl: provider.docsUrl,
          command: provider.command,
          launchWrap: provider.launchWrap,
          requiresConfiguration: provider.requiresConfiguration,
          catalogRefresh: provider.catalogRefresh,
          status: provider.hasStatus
            ? (request) => {
                if (!this.runtime.getProviderStatus)
                  throw new Error("Plugin runtime cannot resolve provider status");
                return this.runtime.getProviderStatus(pluginId, provider.id, request);
              }
            : undefined,
          getCatalogCacheKey: provider.hasCatalogCacheKey
            ? (options) => {
                if (!this.runtime.getProviderCatalogCacheKey)
                  throw new Error("Plugin runtime cannot resolve catalogue keys");
                return this.runtime.getProviderCatalogCacheKey(pluginId, provider.id, options);
              }
            : undefined,
          installation: provider.installation
            ? this.providerInstallation(pluginId, provider.id, provider.installation)
            : undefined,
          icon: provider.iconPath
            ? await readPluginProviderIcon(pluginDirectory, provider.iconPath)
            : undefined,
          connect: (request) => this.runtime.connectProvider(pluginId, provider.id, request),
        }),
      ),
    );
    const ids = registrations.map((provider) => provider.id);
    for (const provider of registrations) {
      this.providers.set(provider.id, {
        ...provider,
      });
    }
    if (ids.length > 0) {
      this.providerIdsByPlugin.set(pluginId, ids);
      this.notifyProviderRegistrations();
    }
  }

  private providerInstallation(
    pluginId: string,
    providerId: string,
    metadata: PluginProviderInstallationMetadata,
  ): ProviderInstallation {
    return {
      installUrl: metadata.installUrl,
      updateUrl: metadata.updateUrl,
      inspect: metadata.hasInspect
        ? (context) => {
            if (!this.runtime.inspectProviderInstallation)
              throw new Error("Plugin runtime cannot inspect provider installations");
            return this.runtime.inspectProviderInstallation(pluginId, providerId, context);
          }
        : undefined,
      checkForUpdates: metadata.hasCheckForUpdates
        ? (context) => {
            if (!this.runtime.checkProviderUpdates)
              throw new Error("Plugin runtime cannot check provider updates");
            return this.runtime.checkProviderUpdates(pluginId, providerId, context);
          }
        : undefined,
      update: metadata.hasUpdate
        ? (context) => {
            if (!this.runtime.updateProvider)
              throw new Error("Plugin runtime cannot update providers");
            return this.runtime.updateProvider(pluginId, providerId, context);
          }
        : undefined,
    };
  }

  private removeProviderRegistrations(pluginId: string): void {
    const ids = this.providerIdsByPlugin.get(pluginId);
    if (!ids) return;
    this.providerIdsByPlugin.delete(pluginId);
    for (const id of ids) this.providers.delete(id);
    this.notifyProviderRegistrations();
  }

  private notifyProviderRegistrations(): void {
    for (const listener of this.providerListeners) listener();
  }

  private async restart(run: () => Promise<void>): Promise<void> {
    const restart = run();
    const settled = restart.catch(() => {});
    this.restarts.add(settled);
    try {
      await restart;
    } finally {
      this.restarts.delete(settled);
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(operation, operation);
    this.lifecycle = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private recordFailure(pluginId: string, error: unknown): void {
    this.errors.set(pluginId, error instanceof Error ? error.message : String(error));
  }

  private async checkRequirements(directory: string): Promise<void> {
    const manifest = await readPluginManifest(directory);
    assertPluginCompatibility({ ...manifest, version: this.daemonVersion, runtime: "daemon" });
  }

  private async updateSource(proposal: PluginUpdateProposal): Promise<PluginUpdateResult> {
    const pluginId = proposal.id;
    const managedSources = this.requireManagedSources();
    const source = this.requireSource(pluginId);
    let candidate = await managedSources.prepareUpdate(proposal, source.path);
    try {
      await this.checkRequirements(candidate.directory);
      await runPluginBuild(candidate.directory, candidate.build, this.logger);
      candidate = await managedSources.place(pluginId, candidate);
      await this.validateCandidate(candidate);
      await managedSources.verifyCandidate(pluginId, candidate, proposal.target);
      await managedSources.assertCurrent(proposal, this.requireSource(pluginId).path);
    } catch (error) {
      await managedSources.discard(candidate);
      throw error;
    }

    const current = this.requireSource(pluginId);
    const isRunning = this.runtime.catalog().some((plugin) => plugin.id === pluginId);
    const shouldActivate =
      current.enabled !== false && this.configStore.get().pluginsEnabled === true;
    if (shouldActivate) {
      await this.restart(async () => {
        if (isRunning) await this.stopPlugin(pluginId);
        try {
          await this.startExplicit(pluginId, candidate.directory);
        } catch (error) {
          let recoveryError: unknown;
          try {
            this.errors.delete(pluginId);
            if (isRunning && this.canPublish(pluginId))
              await this.startExplicit(pluginId, source.path);
          } catch (restoreError) {
            recoveryError = restoreError;
          } finally {
            await managedSources.discard(candidate);
            this.notify(pluginId);
          }
          if (recoveryError)
            throw new Error(
              `Update failed: ${error instanceof Error ? error.message : String(error)}; restoring previous plugin also failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
              { cause: error },
            );
          throw error;
        }
      });
    }
    const activatedSource = this.configStore.get().plugins?.[pluginId];
    if (!activatedSource) {
      await this.stopPlugin(pluginId);
      await managedSources.discard(candidate);
      throw new Error(`Plugin is no longer configured: ${pluginId}`);
    }
    await this.patchSource(pluginId, (currentSource) => ({
      ...currentSource,
      path: candidate.directory,
    }));
    this.errors.delete(pluginId);
    this.notify(pluginId);
    let warning: string | undefined;
    try {
      await managedSources.removeVersion(pluginId, source.path);
    } catch (error) {
      warning = `Plugin updated, but previous installation cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    return {
      id: pluginId,
      outcome: "updated",
      plugin: await this.requireItem(pluginId),
      ...(warning ? { warning } : {}),
    };
  }

  private validateCandidate(candidate: ManagedPluginCandidate): Promise<void> {
    if (!this.runtime.validatePlugin) {
      throw new Error("Plugin runtime cannot validate managed sources");
    }
    return this.runtime.validatePlugin(candidate.directory);
  }

  private requireManagedSources(): ManagedPluginSources {
    if (!this.managedSources) throw new Error("Plugin source management is unavailable");
    return this.managedSources;
  }

  /** Register a plugin's server-side Forge adapters only after its process is ready. */
  private registerPluginForgeProviders(pluginId: string): void {
    const descriptors = this.runtime.forgeProviders?.(pluginId) ?? [];
    if (descriptors.length === 0) return;
    const invoker = this.runtime.invokeForge;
    if (!invoker) {
      throw new Error(`Plugin runtime does not support Forge providers: ${pluginId}`);
    }
    const unregisters: Array<() => void> = [];
    try {
      for (const descriptor of descriptors) {
        const providerId = descriptor.definition.id;
        const proxy = createPluginForgeServiceProxy({
          pluginId,
          descriptor,
          invoker: {
            invokeForge: (currentPluginId, currentProviderId, method, input) =>
              invoker.call(this.runtime, currentPluginId, currentProviderId, method, input),
          },
          logger: this.logger,
        });
        const cloudHosts = new Set(
          (descriptor.definition.cloudHosts ?? [])
            .map((host) => normalizeHost(host))
            .filter(Boolean),
        );
        unregisters.push(
          this.forgeRegistry.register(providerId, {
            createService: () => proxy.service,
            definition: toForgeDefinition(descriptor.definition),
            ...(cloudHosts.size > 0
              ? { matchesHost: (host: string) => cloudHosts.has(normalizeHost(host)) }
              : {}),
            ...(proxy.probeHost ? { probeHost: proxy.probeHost } : {}),
          }),
        );
      }
    } catch (error) {
      for (const unregister of unregisters.toReversed()) unregister();
      throw error;
    }
    this.forgeProviderUnregisters.set(pluginId, unregisters);
  }

  private unregisterPluginForgeProviders(pluginId: string): void {
    const unregisters = this.forgeProviderUnregisters.get(pluginId);
    if (!unregisters) return;
    this.forgeProviderUnregisters.delete(pluginId);
    for (const unregister of unregisters.toReversed()) unregister();
  }

  private unregisterAllForgeProviders(): void {
    for (const pluginId of this.forgeProviderUnregisters.keys()) {
      this.unregisterPluginForgeProviders(pluginId);
    }
  }

  private requireSource(pluginId: string): PluginSource {
    PluginIdSchema.parse(pluginId);
    const source = this.configStore.get().plugins?.[pluginId];
    if (!source) throw new Error(`Plugin is not configured: ${pluginId}`);
    return source;
  }

  private requireEnabledSource(pluginId: string): PluginSource {
    const source = this.requireSource(pluginId);
    if (source.enabled === false) throw new Error(`Plugin is disabled: ${pluginId}`);
    return source;
  }

  private async patchSource(
    pluginId: string,
    update: PluginSource | ((source: PluginSource) => PluginSource),
  ): Promise<void> {
    await this.configStore.patch((current) => {
      const source = current.plugins?.[pluginId];
      if (typeof update === "function" && !source)
        throw new Error(`Plugin is not configured: ${pluginId}`);
      return {
        plugins: {
          ...current.plugins,
          [pluginId]: typeof update === "function" ? update(source!) : update,
        },
      };
    });
  }

  private async removeSource(pluginId: string): Promise<void> {
    await this.configStore.patch((current) => {
      const sources = { ...current.plugins };
      delete sources[pluginId];
      return { plugins: sources };
    });
  }

  private async requireItem(pluginId: string): Promise<PluginListItem> {
    const item = (await this.listPlugins()).find((plugin) => plugin.id === pluginId);
    if (!item) throw new Error(`Plugin is not configured: ${pluginId}`);
    return item;
  }

  private notify(pluginId: string): void {
    for (const listener of this.listeners) listener(pluginId);
  }
}

function resolveLocalPluginPath(directory: string, pluginPath: string | undefined): string {
  if (!pluginPath) return directory;
  if (path.isAbsolute(pluginPath)) throw new Error("Plugin path must be relative to the source");
  const pluginDirectory = path.resolve(directory, pluginPath);
  const relative = path.relative(directory, pluginDirectory);
  const escapesSource =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (escapesSource) throw new Error("Plugin path must stay inside the source directory");
  return pluginDirectory;
}
