import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { i18n } from "@/i18n/i18next";
import type { AudioEngine } from "@/audio";
import { useMemo, useSyncExternalStore } from "react";
import { QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { resolveAppVersion } from "@/utils/app-version";
import { createPluginClientRuntime } from "./client-runtime";
import {
  createMutableServerChannel,
  createServerPaseoApi,
  createServerPluginInvoke,
  type MutableServerChannel,
  type ServerChannel,
} from "./server-channel";
import { createPluginSubscribe } from "./subscriptions";
import { runPluginClientBundle } from "./evaluate";
import { pluginExecutionApprovals } from "./execution-approval";
import type { InstalledPlugin } from "./types";

type CatalogPlugin = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>[number];
export type PluginCatalogStatus = "loading" | "ready" | "error";

const pluginSortCollator = new Intl.Collator();

type PluginIndexEntry = InstalledPlugin | InstalledPlugin[];

function addToPluginIndex(index: Map<string, PluginIndexEntry>, plugin: InstalledPlugin): void {
  const existing = index.get(plugin.id);
  if (existing === undefined) {
    index.set(plugin.id, plugin);
  } else if (Array.isArray(existing)) {
    existing.push(plugin);
  } else {
    index.set(plugin.id, [existing, plugin]);
  }
}

function findMatchingPrevious(
  previousById: Map<string, PluginIndexEntry>,
  entry: CatalogPlugin,
  replacePluginId: string | undefined,
): InstalledPlugin | undefined {
  if (entry.id === replacePluginId) return undefined;
  const candidate = previousById.get(entry.id);
  if (candidate === undefined) return undefined;
  if (Array.isArray(candidate)) {
    for (let i = 0; i < candidate.length; i += 1) {
      const plugin = candidate[i]!;
      if (
        plugin.clientBundle === entry.clientBundle &&
        plugin.requirements?.paseo === entry.requirements?.paseo &&
        plugin.requirements?.app === entry.requirements?.app
      ) {
        return plugin;
      }
    }
    return undefined;
  }
  return candidate.clientBundle === entry.clientBundle &&
    candidate.requirements?.paseo === entry.requirements?.paseo &&
    candidate.requirements?.app === entry.requirements?.app
    ? candidate
    : undefined;
}

function findPreservedPlugin(
  preservedById: Map<string, PluginIndexEntry>,
  id: string,
  clientBundle: string,
): InstalledPlugin | undefined {
  const candidate = preservedById.get(id);
  if (candidate === undefined) return undefined;
  if (Array.isArray(candidate)) {
    for (let i = 0; i < candidate.length; i += 1) {
      const plugin = candidate[i]!;
      if (plugin.clientBundle === clientBundle) return plugin;
    }
    return undefined;
  }
  return candidate.clientBundle === clientBundle ? candidate : undefined;
}

function collectTimelineBundles(plugins: InstalledPlugin[]): string[] {
  const bundles: string[] = [];
  for (let i = 0; i < plugins.length; i += 1) {
    const plugin = plugins[i]!;
    if (plugin.timelineTransformers.length > 0) {
      bundles.push(`${plugin.id}\0${plugin.clientBundle}`);
    }
  }
  return bundles;
}

function samePluginList(left: InstalledPlugin[], right: InstalledPlugin[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function timelineBundlesChanged(previous: string[], installed: string[]): boolean {
  if (previous.length !== installed.length) return true;
  for (let i = 0; i < previous.length; i += 1) {
    if (previous[i] !== installed[i]) return true;
  }
  return false;
}

export class PluginRegistry {
  private readonly byHost = new Map<string, InstalledPlugin[]>();
  private readonly listeners = new Set<() => void>();
  private snapshot: InstalledPlugin[] = [];
  private readonly disposed = new WeakSet<InstalledPlugin>();
  private readonly sortKeys = new WeakMap<InstalledPlugin, string>();
  private readonly evaluationErrors = new Map<string, string>();
  private readonly catalogStatuses = new Map<string, PluginCatalogStatus>();
  /** Server-anchored transport per host; outlives DaemonClient disconnects and swaps. */
  private readonly channels = new Map<string, ServerChannel>();
  private readonly directChannels = new Map<string, MutableServerChannel>();

  constructor(
    private readonly dependencies: {
      localeSource: import("@getpaseo/plugin/client/host").PluginLocaleSource;
      version: string | null;
      createRuntime: typeof createPluginClientRuntime;
      /**
       * Checks whether `(serverId, pluginId)` is approved to evaluate client code.
       * Required so no caller can omit the gate; pass `null` only in unit tests that
       * exercise unrelated registry mechanics.
       */
      isExecutionApproved: ((serverId: string, pluginId: string) => boolean) | null;
    },
  ) {}

  isCompatible(entry: Pick<CatalogPlugin, "id" | "requirements">): boolean {
    try {
      assertPluginCompatibility({ ...entry, version: this.dependencies.version, runtime: "app" });
      return true;
    } catch {
      return false;
    }
  }

  private isAllowed(serverId: string, pluginId: string): boolean {
    return this.dependencies.isExecutionApproved === null
      ? true
      : this.dependencies.isExecutionApproved(serverId, pluginId);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): InstalledPlugin[] => this.snapshot;

  getEvaluationError(serverId: string, pluginId: string): string | undefined {
    return this.evaluationErrors.get(`${serverId}/${pluginId}`);
  }

  getCatalogStatus(serverId: string): PluginCatalogStatus {
    return this.catalogStatuses.get(serverId) ?? "loading";
  }

  setCatalogStatus(serverId: string, status: PluginCatalogStatus): void {
    if (this.catalogStatuses.get(serverId) === status) return;
    this.catalogStatuses.set(serverId, status);
    for (const listener of this.listeners) listener();
  }

  private resolveHostChannel(
    serverId: string,
    options: { client?: DaemonClient; channel?: ServerChannel },
  ): ServerChannel {
    if (options.channel) {
      const existingDirect = this.directChannels.get(serverId);
      if (existingDirect) {
        existingDirect.dispose();
        this.directChannels.delete(serverId);
      }
      this.channels.set(serverId, options.channel);
      return options.channel;
    }
    let direct = this.directChannels.get(serverId);
    if (!direct) {
      direct = createMutableServerChannel(serverId, options.client ?? null);
      this.directChannels.set(serverId, direct);
      this.channels.set(serverId, direct);
    } else if (options.client !== undefined) {
      direct.setClient(options.client);
    }
    return direct;
  }

  installCatalog(
    serverId: string,
    catalog: CatalogPlugin[],
    options: {
      replacePluginId?: string;
      client?: DaemonClient;
      channel?: ServerChannel;
      audio: Pick<AudioEngine, "play">;
    },
  ): boolean {
    const previous = this.byHost.get(serverId) ?? [];
    const previousErrors = this.hostEvaluationErrors(serverId);
    const channel = this.resolveHostChannel(serverId, options);
    const previousTimelineBundles = collectTimelineBundles(previous);
    const previousById = new Map<string, PluginIndexEntry>();
    for (let i = 0; i < previous.length; i += 1) {
      addToPluginIndex(previousById, previous[i]!);
    }
    const preserved: InstalledPlugin[] = [];
    const preservedSet = new Set<InstalledPlugin>();
    const preservedById = new Map<string, PluginIndexEntry>();
    for (let i = 0; i < catalog.length; i += 1) {
      const entry = catalog[i]!;
      if (!this.isAllowed(serverId, entry.id)) continue;
      const existing = findMatchingPrevious(previousById, entry, options.replacePluginId);
      if (existing !== undefined) {
        preserved.push(existing);
        preservedSet.add(existing);
        addToPluginIndex(preservedById, existing);
      }
    }
    const removed: InstalledPlugin[] = [];
    for (let i = 0; i < previous.length; i += 1) {
      const plugin = previous[i]!;
      if (!preservedSet.has(plugin)) removed.push(plugin);
    }
    if (removed.length > 0) {
      this.byHost.set(serverId, preserved);
      this.publish();
      for (const plugin of removed) this.dispose(plugin);
    }
    const installed: InstalledPlugin[] = [];
    for (let i = 0; i < catalog.length; i += 1) {
      const plugin = this.installPlugin({
        serverId,
        entry: catalog[i]!,
        preservedById,
        channel,
        audio: options.audio,
      });
      if (plugin !== null) installed.push(plugin);
    }
    this.pruneStaleEvaluationErrors(serverId, catalog);
    this.byHost.set(serverId, installed);
    // An unchanged catalog keeps the snapshot, so timeline projections cached against the
    // installed transformers stay valid across a reconnect.
    const unchanged =
      samePluginList(installed, previous) && this.hostEvaluationErrors(serverId) === previousErrors;
    if (!unchanged) this.publish();
    return timelineBundlesChanged(previousTimelineBundles, collectTimelineBundles(installed));
  }

  private pruneStaleEvaluationErrors(serverId: string, catalog: CatalogPlugin[]): void {
    if (this.evaluationErrors.size === 0) return;
    const configuredIds = new Set<string>();
    for (let i = 0; i < catalog.length; i += 1) {
      configuredIds.add(catalog[i]!.id);
    }
    const prefix = `${serverId}/`;
    for (const key of this.evaluationErrors.keys()) {
      if (key.startsWith(prefix) && !configuredIds.has(key.slice(prefix.length))) {
        this.evaluationErrors.delete(key);
      }
    }
  }

  /** Disposes any active installations for `serverId` that are no longer approved (e.g. blocked offline). */
  pruneDisallowed(serverId: string): void {
    const previous = this.byHost.get(serverId);
    if (!previous || previous.length === 0) return;
    const kept = previous.filter((plugin) => this.isAllowed(serverId, plugin.id));
    const removed = previous.filter((plugin) => !this.isAllowed(serverId, plugin.id));
    if (removed.length === 0) return;
    for (const plugin of removed) {
      this.evaluationErrors.delete(`${serverId}/${plugin.id}`);
    }
    this.byHost.set(serverId, kept);
    this.publish();
    for (const plugin of removed) this.dispose(plugin);
  }

  removeHost(serverId: string): void {
    const hadCatalog = this.catalogStatuses.delete(serverId);
    const installed = this.byHost.get(serverId);
    if (!installed) {
      this.directChannels.get(serverId)?.dispose();
      this.directChannels.delete(serverId);
      this.channels.delete(serverId);
      if (hadCatalog) {
        for (const listener of this.listeners) listener();
      }
      return;
    }
    for (const plugin of installed) this.dispose(plugin);
    for (const key of this.evaluationErrors.keys()) {
      if (key.startsWith(`${serverId}/`)) this.evaluationErrors.delete(key);
    }
    this.byHost.delete(serverId);
    this.directChannels.get(serverId)?.dispose();
    this.directChannels.delete(serverId);
    this.channels.delete(serverId);
    this.publish();
  }

  // Keep the closures for one installation out of the scope that holds the previous catalog.
  private installPlugin({
    serverId,
    entry,
    preservedById,
    channel,
    audio,
  }: {
    serverId: string;
    entry: CatalogPlugin;
    preservedById: Map<string, PluginIndexEntry>;
    channel: ServerChannel;
    audio: Pick<AudioEngine, "play">;
  }): InstalledPlugin | null {
    const key = `${serverId}/${entry.id}`;
    let installation: InstalledPlugin | undefined;
    try {
      if (!entry.clientBundle) return null;
      const existing = findPreservedPlugin(preservedById, entry.id, entry.clientBundle);
      if (
        existing &&
        existing.requirements?.paseo === entry.requirements?.paseo &&
        existing.requirements?.app === entry.requirements?.app &&
        this.isAllowed(serverId, entry.id)
      ) {
        this.evaluationErrors.delete(key);
        return existing;
      }
      assertPluginCompatibility({ ...entry, version: this.dependencies.version, runtime: "app" });
      if (!this.isAllowed(serverId, entry.id)) {
        this.evaluationErrors.delete(key);
        return null;
      }
      if (existing) {
        this.evaluationErrors.delete(key);
        return existing;
      }
      const lifetime = new AbortController();
      installation = {
        lifetime,
        locale: this.dependencies.localeSource.getLocale(),
        i18n: new PluginTranslationRuntime(this.dependencies.localeSource),
        paseo: createServerPaseoApi({ channel, signal: lifetime.signal }),
        invoke: createServerPluginInvoke({
          channel,
          pluginId: entry.id,
          lifetime: lifetime.signal,
        }),
        subscribe: createPluginSubscribe({
          channel,
          pluginId: entry.id,
          lifetime: lifetime.signal,
        }),
        id: entry.id,
        serverId,
        clientBundle: entry.clientBundle,
        requirements: entry.requirements,
        queryClient: new QueryClient(),
        cleanup: () => undefined,
        surfaces: [],
        settingsScreens: [],
        sidebarViews: [],
        sidebarItems: { header: [], footer: [] },
        legacySidebarItems: [],
        workspaceRowBadgeItems: [],
        filePanels: [],
        composerItems: [],
        composerPillItems: [],
        newWorkspaceItems: [],
        workspacePanels: [],
        actions: [],
        keybindings: [],
        commandCenterItems: [],
        clientSlashCommands: [],
        attachmentSources: [],
        themes: [],
        chatFooterItems: [],
        timelineTransformers: [],
        timelineRenderers: [],
        notificationOpenHandlers: [],
      };
      const unsubscribeTranslations = installation.i18n.subscribe(() => this.publish());
      installation.lifetime.signal.addEventListener("abort", unsubscribeTranslations, {
        once: true,
      });
      const runtime = this.dependencies.createRuntime(installation, audio);
      const evaluated = runPluginClientBundle(
        { serverId, pluginId: entry.id },
        entry.clientBundle,
        runtime,
        () => this.publish(),
      );
      Object.assign(installation, evaluated);
      const paseo = installation.paseo;
      installation.cleanup = async () => {
        const results = await Promise.allSettled([paseo.dispose(), evaluated.cleanup()]);
        const failures = results.filter((result) => result.status === "rejected");
        if (failures.length)
          throw new AggregateError(
            failures.map((result) => result.reason),
            "Plugin cleanup failed",
          );
      };
      this.sortKeys.set(installation, key);
      this.evaluationErrors.delete(key);
      return installation;
    } catch (error) {
      installation?.lifetime.abort();
      installation?.i18n.dispose();
      void installation?.paseo
        .dispose()
        .catch((failure) => console.warn(`[Plugins] API cleanup failed for ${key}`, failure));
      this.evaluationErrors.set(key, error instanceof Error ? error.message : String(error));
      console.warn(`[Plugins] Failed to evaluate ${serverId}/${entry.id}`, error);
      return null;
    }
  }

  private hostEvaluationErrors(serverId: string): string {
    if (this.evaluationErrors.size === 0) return "[]";
    const prefix = `${serverId}/`;
    return JSON.stringify(
      [...this.evaluationErrors].filter(([key]) => key.startsWith(prefix)).sort(),
    );
  }

  private getSortKey(plugin: InstalledPlugin): string {
    let sortKey = this.sortKeys.get(plugin);
    if (sortKey === undefined) {
      sortKey = `${plugin.serverId}/${plugin.id}`;
      this.sortKeys.set(plugin, sortKey);
    }
    return sortKey;
  }

  private dispose(plugin: InstalledPlugin): void {
    if (this.disposed.has(plugin)) return;
    this.disposed.add(plugin);
    plugin.lifetime.abort();
    plugin.i18n.dispose();
    plugin.queryClient.clear();
    try {
      void Promise.resolve(plugin.cleanup()).catch((error) => {
        console.warn(`[Plugins] Cleanup failed for ${plugin.serverId}/${plugin.id}`, error);
      });
    } catch (error) {
      console.warn(`[Plugins] Cleanup failed for ${plugin.serverId}/${plugin.id}`, error);
    }
  }

  private publish(): void {
    const keyed: Array<{ plugin: InstalledPlugin; sortKey: string }> = [];
    for (const plugins of this.byHost.values()) {
      for (let i = 0; i < plugins.length; i += 1) {
        const plugin = plugins[i]!;
        keyed.push({ plugin, sortKey: this.getSortKey(plugin) });
      }
    }
    keyed.sort((left, right) => pluginSortCollator.compare(left.sortKey, right.sortKey));
    const snapshot: InstalledPlugin[] = [];
    for (let i = 0; i < keyed.length; i += 1) {
      const plugin = keyed[i]!.plugin;
      // A new presentation snapshot invalidates label selectors without replacing the installation lifetime.
      snapshot.push({ ...plugin, locale: plugin.i18n.locale });
    }
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

export const pluginRegistry = new PluginRegistry({
  localeSource: {
    getLocale: () => i18n.resolvedLanguage ?? i18n.language,
    subscribe: (listener) => {
      i18n.on("languageChanged", listener);
      return () => {
        i18n.off("languageChanged", listener);
      };
    },
  },
  version: resolveAppVersion(),
  createRuntime: createPluginClientRuntime,
  isExecutionApproved: (serverId, pluginId) =>
    pluginExecutionApprovals.isApproved(serverId, pluginId),
});

export function useInstalledPlugins(): InstalledPlugin[] {
  return useSyncExternalStore(
    pluginRegistry.subscribe,
    pluginRegistry.getSnapshot,
    pluginRegistry.getSnapshot,
  );
}

export function useInstalledPlugin(serverId: string, pluginId: string): InstalledPlugin | null {
  return (
    useInstalledPlugins().find(
      (plugin) => plugin.serverId === serverId && plugin.id === pluginId,
    ) ?? null
  );
}

export function usePluginCatalogStatus(serverId: string | null | undefined): PluginCatalogStatus {
  return useSyncExternalStore(
    pluginRegistry.subscribe,
    () => (serverId ? pluginRegistry.getCatalogStatus(serverId) : "loading"),
    () => (serverId ? pluginRegistry.getCatalogStatus(serverId) : "loading"),
  );
}

/** Why the app could not run the plugin's client bundle, updated when the host's catalog changes. */
export function usePluginEvaluationError(serverId: string, pluginId: string): string | undefined {
  const read = () => pluginRegistry.getEvaluationError(serverId, pluginId);
  return useSyncExternalStore(pluginRegistry.subscribe, read, read);
}

export function usePluginInstallations(pluginId: string): InstalledPlugin[] {
  const installed = useInstalledPlugins();
  return useMemo(() => installed.filter((plugin) => plugin.id === pluginId), [installed, pluginId]);
}
