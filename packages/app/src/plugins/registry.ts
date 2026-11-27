import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { i18n } from "@/i18n/i18next";
import type { AudioEngine } from "@/audio";
import { useMemo, useSyncExternalStore } from "react";
import { QueryClient } from "@tanstack/react-query";
import { createPaseoApi } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { resolveAppVersion } from "@/utils/app-version";
import { createPluginClientRuntime } from "./client-runtime";
import { createPluginSubscribe } from "./subscriptions";
import { runPluginClientBundle } from "./evaluate";
import { pluginExecutionApprovals } from "./execution-approval";
import type { InstalledPlugin } from "./types";

type CatalogPlugin = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>[number];
export type PluginCatalogStatus = "loading" | "ready" | "error";

export class PluginRegistry {
  private readonly byHost = new Map<string, InstalledPlugin[]>();
  private readonly listeners = new Set<() => void>();
  private snapshot: InstalledPlugin[] = [];
  private readonly disposed = new WeakSet<InstalledPlugin>();
  private readonly evaluationErrors = new Map<string, string>();
  private readonly catalogStatuses = new Map<string, PluginCatalogStatus>();
  /** The client each host's installations were bound to; their Paseo API and RPCs call it. */
  private readonly clientByHost = new Map<string, DaemonClient>();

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

  installCatalog(
    serverId: string,
    catalog: CatalogPlugin[],
    options: {
      replacePluginId?: string;
      client: DaemonClient;
      audio: Pick<AudioEngine, "play">;
    },
  ): boolean {
    const previous = this.byHost.get(serverId) ?? [];
    const previousErrors = this.hostEvaluationErrors(serverId);
    // Installations call the client they were created with, so a new client replaces them all.
    const sameClient = this.clientByHost.get(serverId) === options.client;
    this.clientByHost.set(serverId, options.client);
    const previousTimelineBundles = previous
      .filter((plugin) => plugin.timelineTransformers.length > 0)
      .map((plugin) => `${plugin.id}\0${plugin.clientBundle}`);
    const preserved = catalog.flatMap((entry) => {
      if (!sameClient) return [];
      if (!this.isAllowed(serverId, entry.id)) return [];
      const existing = previous.find(
        (plugin) =>
          plugin.id !== options.replacePluginId &&
          plugin.id === entry.id &&
          plugin.clientBundle === entry.clientBundle &&
          plugin.requirements?.paseo === entry.requirements?.paseo &&
          plugin.requirements?.app === entry.requirements?.app,
      );
      return existing ? [existing] : [];
    });
    const removed = previous.filter((plugin) => !preserved.includes(plugin));
    if (removed.length > 0) {
      this.byHost.set(serverId, preserved);
      this.publish();
      for (const plugin of removed) this.dispose(plugin);
    }
<<<<<<< HEAD
    const installed = catalog.flatMap((entry) =>
      this.installPlugin({
        serverId,
        entry,
        preserved,
        client: options.client,
        audio: options.audio,
      }),
    );
=======
    const installed = catalog.flatMap((entry) => {
      const key = `${serverId}/${entry.id}`;
      let installation: InstalledPlugin | undefined;
      try {
        if (!entry.clientBundle) return [];
        assertPluginCompatibility({ ...entry, version: this.dependencies.version, runtime: "app" });
        const existing = preserved.find(
          (plugin) => plugin.id === entry.id && plugin.clientBundle === entry.clientBundle,
        );
        if (existing) {
          this.evaluationErrors.delete(key);
          return [existing];
        }
        const client = options.client;
        const lifetime = new AbortController();
        installation = {
          lifetime,
          locale: this.dependencies.localeSource.getLocale(),
          i18n: new PluginTranslationRuntime(this.dependencies.localeSource),
          paseo: createPaseoApi(client),
          invoke: (method, input) => client.invokePluginRpc(entry.id, method, input),
          subscribe: createPluginSubscribe({
            client,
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
          newWorkspaceItems: [],
          workspacePanels: [],
          commandCenterItems: [],
          clientSlashCommands: [],
          attachmentSources: [],
          themes: [],
          timelineTransformers: [],
          timelineRenderers: [],
          notificationOpenHandlers: [],
          timelineFooters: [],
        };
        const unsubscribeTranslations = installation.i18n.subscribe(() => this.publish());
        installation.lifetime.signal.addEventListener("abort", unsubscribeTranslations, {
          once: true,
        });
        const runtime = this.dependencies.createRuntime(installation, options.audio);
        const evaluated = runPluginClientBundle(entry.id, entry.clientBundle, runtime, () =>
          this.publish(),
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
        this.evaluationErrors.delete(key);
        return [installation];
      } catch (error) {
        installation?.lifetime.abort();
        installation?.i18n.dispose();
        void installation?.paseo
          .dispose()
          .catch((failure) => console.warn(`[Plugins] API cleanup failed for ${key}`, failure));
        this.evaluationErrors.set(key, error instanceof Error ? error.message : String(error));
        console.warn(`[Plugins] Failed to evaluate ${serverId}/${entry.id}`, error);
        return [];
      }
    });
>>>>>>> 79f1697ea (feat(plugins): add agent timeline footer contributions)
    const configuredIds = new Set(catalog.map((entry) => entry.id));
    for (const key of this.evaluationErrors.keys()) {
      if (key.startsWith(`${serverId}/`) && !configuredIds.has(key.slice(serverId.length + 1))) {
        this.evaluationErrors.delete(key);
      }
    }
    this.byHost.set(serverId, installed);
    // An unchanged catalog keeps the snapshot, so timeline projections cached against the
    // installed transformers stay valid across a reconnect.
    const unchanged =
      installed.length === previous.length &&
      installed.every((plugin, index) => plugin === previous[index]) &&
      this.hostEvaluationErrors(serverId) === previousErrors;
    if (!unchanged) this.publish();
    const installedTimelineBundles = installed
      .filter((plugin) => plugin.timelineTransformers.length > 0)
      .map((plugin) => `${plugin.id}\0${plugin.clientBundle}`);
    return (
      previousTimelineBundles.length !== installedTimelineBundles.length ||
      previousTimelineBundles.some((bundle, index) => bundle !== installedTimelineBundles[index])
    );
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
    this.clientByHost.delete(serverId);
    this.publish();
  }

  // Keep the closures for one installation out of the scope that holds the previous catalog.
  private installPlugin({
    serverId,
    entry,
    preserved,
    client,
    audio,
  }: {
    serverId: string;
    entry: CatalogPlugin;
    preserved: InstalledPlugin[];
    client: DaemonClient;
    audio: Pick<AudioEngine, "play">;
  }): InstalledPlugin[] {
    const key = `${serverId}/${entry.id}`;
    let installation: InstalledPlugin | undefined;
    try {
      if (!entry.clientBundle) return [];
      assertPluginCompatibility({ ...entry, version: this.dependencies.version, runtime: "app" });
      if (!this.isAllowed(serverId, entry.id)) {
        this.evaluationErrors.delete(key);
        return [];
      }
      const existing = preserved.find(
        (plugin) => plugin.id === entry.id && plugin.clientBundle === entry.clientBundle,
      );
      if (existing) {
        this.evaluationErrors.delete(key);
        return [existing];
      }
      const lifetime = new AbortController();
      installation = {
        lifetime,
        locale: this.dependencies.localeSource.getLocale(),
        i18n: new PluginTranslationRuntime(this.dependencies.localeSource),
        paseo: createPaseoApi(client),
        invoke: (method, input) => client.invokePluginRpc(entry.id, method, input),
        subscribe: createPluginSubscribe({
          client,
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
        timelineFooters: [],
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
      this.evaluationErrors.delete(key);
      return [installation];
    } catch (error) {
      installation?.lifetime.abort();
      installation?.i18n.dispose();
      void installation?.paseo
        .dispose()
        .catch((failure) => console.warn(`[Plugins] API cleanup failed for ${key}`, failure));
      this.evaluationErrors.set(key, error instanceof Error ? error.message : String(error));
      console.warn(`[Plugins] Failed to evaluate ${serverId}/${entry.id}`, error);
      return [];
    }
  }

  private hostEvaluationErrors(serverId: string): string {
    const prefix = `${serverId}/`;
    return JSON.stringify(
      [...this.evaluationErrors].filter(([key]) => key.startsWith(prefix)).sort(),
    );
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
    this.snapshot = [...this.byHost.values()]
      .flat()
      // A new presentation snapshot invalidates label selectors without replacing the installation lifetime.
      // eslint-disable-next-line no-map-spread
      .map((plugin) => ({ ...plugin, locale: plugin.i18n.locale }))
      .sort((left, right) =>
        `${left.serverId}/${left.id}`.localeCompare(`${right.serverId}/${right.id}`),
      );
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

export function usePluginCatalogStatus(serverId: string): PluginCatalogStatus {
  return useSyncExternalStore(
    pluginRegistry.subscribe,
    () => pluginRegistry.getCatalogStatus(serverId),
    () => pluginRegistry.getCatalogStatus(serverId),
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
