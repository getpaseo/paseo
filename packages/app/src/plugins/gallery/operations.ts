import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  PluginListItem,
  PluginUpdatePreview,
  PluginUpdateProposal,
} from "@getpaseo/protocol/messages";
import { patchDaemonConfig } from "@/data/daemon-config";
import { pluginListQueryKey, pluginUpdatesQueryKey } from "@/plugins/plugin-list";
import { pluginErrorText } from "./error-text";

export type PluginOperationKind =
  | "install"
  | "update"
  | "enable"
  | "disable"
  | "reload"
  | "require"
  | "unrequire"
  | "remove";

export type PluginOperation =
  | { kind: PluginOperationKind; status: "running" }
  | { kind: "install" | "update"; status: "failed"; error: string };

/**
 * What is happening to one plugin across hosts. `progress` counts the hosts of one kind of change,
 * so the same change started on another host midway joins the count and a different one does not.
 */
export interface PluginRun {
  hosts: ReadonlyMap<string, PluginOperation>;
  progress: { kind: PluginOperationKind; done: number; total: number } | null;
}

type Listener = () => void;

export const IDLE_PLUGIN_RUN: PluginRun = { hosts: new Map(), progress: null };

/**
 * Runs outlive the screen that started them: leaving Plugins and coming back midway still shows
 * the run on its row. They are keyed by listing ID or plugin ID. A finished run leaves no entry;
 * the plugin list says what changed. A failed install or update stays until something else starts
 * for the plugin on that host.
 */
const runs = new Map<string, PluginRun>();
const listeners = new Set<Listener>();

function setRun(subject: string, run: PluginRun) {
  if (run.hosts.size === 0 && !run.progress) runs.delete(subject);
  else runs.set(subject, run);
  for (const listener of listeners) listener();
}

function subscribe(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPluginRun(subject: string | undefined): PluginRun {
  return (subject && runs.get(subject)) || IDLE_PLUGIN_RUN;
}

function useSubjectRun(subject: string | undefined): PluginRun {
  const read = useCallback(() => getPluginRun(subject), [subject]);
  return useSyncExternalStore(subscribe, read, read);
}

/** A plugin's two names. An install is known by its listing before the plugin has an ID. */
export interface PluginRunSubjects {
  listingId?: string;
  pluginId?: string;
}

/** Everything running or failed for a plugin, under either name. */
export function usePluginRun({ listingId, pluginId }: PluginRunSubjects): PluginRun {
  const install = useSubjectRun(listingId);
  const change = useSubjectRun(pluginId === listingId ? undefined : pluginId);
  return useMemo(() => {
    if (install === IDLE_PLUGIN_RUN) return change;
    if (change === IDLE_PLUGIN_RUN) return install;
    return {
      hosts: new Map([...install.hosts, ...change.hosts]),
      progress: install.progress ?? change.progress,
    };
  }, [change, install]);
}

/** The part of a run that is on one host. */
export function runOnHost(run: PluginRun, serverId: string): PluginRun {
  const operation = run.hosts.get(serverId);
  if (!operation) return IDLE_PLUGIN_RUN;
  return {
    hosts: new Map([[serverId, operation]]),
    progress: operation.status === "running" ? { kind: operation.kind, done: 0, total: 1 } : null,
  };
}

/** The installs or updates that failed and have not been tried again. */
export function failuresIn(run: PluginRun, kind: "install" | "update") {
  return [...run.hosts].flatMap(([serverId, operation]) =>
    operation.status === "failed" && operation.kind === kind
      ? [{ serverId, error: operation.error }]
      : [],
  );
}

/** Forgets a failed run once its error has been read. A running one keeps going. */
export function dismissFailedOperation(serverId: string, subject: string) {
  const run = getPluginRun(subject);
  if (run.hosts.get(serverId)?.status !== "failed") return;
  const hosts = new Map(run.hosts);
  hosts.delete(serverId);
  setRun(subject, { ...run, hosts });
}

/** Which change `progress` counts when several run at once: the ones that take a while come first. */
const PROGRESS_ORDER: readonly PluginOperationKind[] = [
  "install",
  "update",
  "remove",
  "enable",
  "disable",
  "reload",
  "require",
  "unrequire",
];

function countProgress(
  hosts: PluginRun["hosts"],
  previous: PluginRun["progress"],
  finished?: PluginOperationKind,
): PluginRun["progress"] {
  const running = [...hosts.values()].filter(({ status }) => status === "running");
  const kind = PROGRESS_ORDER.find((candidate) => running.some((item) => item.kind === candidate));
  if (!kind) return null;
  let done = previous?.kind === kind ? previous.done : 0;
  if (finished === kind) done += 1;
  return { kind, done, total: done + running.filter((item) => item.kind === kind).length };
}

/** False when something is already running for the plugin on that host. */
function start(serverId: string, subject: string, kind: PluginOperationKind): boolean {
  const run = getPluginRun(subject);
  if (run.hosts.get(serverId)?.status === "running") return false;
  const hosts = new Map(run.hosts).set(serverId, { kind, status: "running" });
  setRun(subject, { hosts, progress: countProgress(hosts, run.progress) });
  return true;
}

function finish(serverId: string, subject: string, failure?: PluginOperation) {
  const run = getPluginRun(subject);
  const hosts = new Map(run.hosts);
  if (failure) hosts.set(serverId, failure);
  else hosts.delete(serverId);
  const finished = run.hosts.get(serverId)?.kind;
  setRun(subject, { hosts, progress: countProgress(hosts, run.progress, finished) });
}

/** How one plugin's change ended on one host. A host that failed never stops the others. */
export type HostOutcome =
  | { serverId: string; subject: string; status: "done"; plugin?: PluginListItem }
  | { serverId: string; subject: string; status: "failed"; error: string };

type PluginHostClient = Pick<
  DaemonClient,
  | "applyPluginUpdates"
  | "disablePlugin"
  | "enablePlugin"
  | "installPluginSource"
  | "patchDaemonConfig"
  | "reloadPlugin"
  | "removePlugin"
  | "setPluginRequired"
>;

/** How operations reach hosts and where they write what changed. */
export interface PluginHostAccess {
  queryClient: QueryClient;
  getClient(serverId: string): PluginHostClient | null;
}

function requireClient(access: PluginHostAccess, serverId: string): PluginHostClient {
  const client = access.getClient(serverId);
  if (!client) throw new Error("Plugin host is offline");
  return client;
}

function writePlugin(access: PluginHostAccess, serverId: string, plugin: PluginListItem) {
  access.queryClient.setQueryData<PluginListItem[]>(
    pluginListQueryKey(serverId),
    (plugins = []) => {
      const others = plugins.filter((candidate) => candidate.id !== plugin.id);
      return [...others, plugin].sort((left, right) => left.id.localeCompare(right.id));
    },
  );
}

export interface PluginInstall {
  /** A registry ID such as `acme/example`, or any source the CLI accepts. */
  source: string;
  /** Where the run shows: the listing ID or plugin ID. */
  subject: string;
}

export interface InstallHost {
  serverId: string;
  /** Plugins are off on the host; the confirmation said installing turns them on. */
  enablePlugins: boolean;
}

/** Installs on every host at once, and one plugin after another on each. */
export async function installPlugins(
  access: PluginHostAccess,
  { plugins, hosts }: { plugins: readonly PluginInstall[]; hosts: readonly InstallHost[] },
): Promise<HostOutcome[]> {
  const outcomes = await Promise.all(
    hosts.map((host) => {
      const queued = plugins.filter(({ subject }) => start(host.serverId, subject, "install"));
      return installInOrder(access, host, queued, (outcome) =>
        finish(
          host.serverId,
          outcome.subject,
          outcome.status === "failed"
            ? { kind: "install", status: "failed", error: outcome.error }
            : undefined,
        ),
      );
    }),
  );
  return outcomes.flat();
}

/** Installs a source on every host at once. No row shows it, so its caller keeps track of it. */
export async function installSource(
  access: PluginHostAccess,
  { source, hosts }: { source: string; hosts: readonly InstallHost[] },
): Promise<HostOutcome[]> {
  const outcomes = await Promise.all(
    hosts.map((host) => installInOrder(access, host, [{ source, subject: source }])),
  );
  return outcomes.flat();
}

async function installInOrder(
  access: PluginHostAccess,
  { serverId, enablePlugins }: InstallHost,
  plugins: readonly PluginInstall[],
  onOutcome?: (outcome: HostOutcome) => void,
): Promise<HostOutcome[]> {
  const outcomes: HostOutcome[] = [];
  let mustEnable = enablePlugins;
  function settle(outcome: HostOutcome) {
    outcomes.push(outcome);
    onOutcome?.(outcome);
  }
  for (const { source, subject } of plugins) {
    try {
      const client = requireClient(access, serverId);
      if (mustEnable) {
        const patch = { pluginsEnabled: true };
        await patchDaemonConfig({ client, queryClient: access.queryClient, serverId, patch });
        mustEnable = false;
      }
      const plugin = await client.installPluginSource({ source });
      // Write the result before saying it is done, so the row goes straight to Installed.
      writePlugin(access, serverId, plugin);
      settle({ serverId, subject, status: "done", plugin });
    } catch (cause) {
      settle({ serverId, subject, status: "failed", error: pluginErrorText(cause) });
    }
  }
  return outcomes;
}

export interface HostUpdates {
  serverId: string;
  proposals: readonly PluginUpdateProposal[];
}

/** Applies each host's updates in one request per host, all hosts at once. */
export async function updatePlugins(
  access: PluginHostAccess,
  updates: readonly HostUpdates[],
): Promise<HostOutcome[]> {
  const outcomes = await Promise.all(updates.map((update) => updateHost(access, update)));
  return outcomes.flat();
}

async function updateHost(
  access: PluginHostAccess,
  { serverId, proposals }: HostUpdates,
): Promise<HostOutcome[]> {
  const started = proposals.filter(({ id }) => start(serverId, id, "update"));
  if (started.length === 0) return [];
  const outcomes = await applyUpdates(access, serverId, started);
  for (const outcome of outcomes) {
    if (outcome.status === "done") finish(serverId, outcome.subject);
    else {
      const { subject, error } = outcome;
      finish(serverId, subject, { kind: "update", status: "failed", error });
    }
  }
  // A proposal fails when the plugin changed since it was reviewed; Retry needs a fresh one.
  if (outcomes.some(({ status }) => status === "failed"))
    void access.queryClient.invalidateQueries({ queryKey: pluginUpdatesQueryKey(serverId) });
  return outcomes;
}

async function applyUpdates(
  access: PluginHostAccess,
  serverId: string,
  proposals: PluginUpdateProposal[],
): Promise<HostOutcome[]> {
  try {
    const results = await requireClient(access, serverId).applyPluginUpdates(proposals);
    const updatedIds = new Set<string>();
    const outcomes = proposals.map(({ id }): HostOutcome => {
      const result = results.find((candidate) => candidate.id === id);
      if (result?.outcome !== "updated" || !result.plugin)
        return { serverId, subject: id, status: "failed", error: result?.error ?? "Update failed" };
      writePlugin(access, serverId, result.plugin);
      updatedIds.add(id);
      return { serverId, subject: id, status: "done", plugin: result.plugin };
    });
    access.queryClient.setQueryData<PluginUpdatePreview[]>(
      pluginUpdatesQueryKey(serverId),
      (previews) => previews?.filter((preview) => !updatedIds.has(preview.id)),
    );
    return outcomes;
  } catch (cause) {
    const error = pluginErrorText(cause);
    return proposals.map(({ id }) => ({ serverId, subject: id, status: "failed", error }));
  }
}

/** Runs one change to a plugin on every host at once and collects how each ended. */
async function changeOnHosts(
  pluginId: string,
  kind: PluginOperationKind,
  serverIds: readonly string[],
  change: (serverId: string) => Promise<PluginListItem | undefined>,
): Promise<HostOutcome[]> {
  const started = serverIds.filter((serverId) => start(serverId, pluginId, kind));
  return Promise.all(
    started.map(async (serverId): Promise<HostOutcome> => {
      try {
        const plugin = await change(serverId);
        return { serverId, subject: pluginId, status: "done", plugin };
      } catch (cause) {
        const error = pluginErrorText(cause);
        return { serverId, subject: pluginId, status: "failed", error };
      } finally {
        finish(serverId, pluginId);
      }
    }),
  );
}

/** A change that answers with the plugin as it now is. */
export type PluginChange = "enable" | "disable" | "reload" | "require" | "unrequire";

function requestChange(client: PluginHostClient, pluginId: string, change: PluginChange) {
  switch (change) {
    case "enable":
      return client.enablePlugin(pluginId);
    case "disable":
      return client.disablePlugin(pluginId);
    case "reload":
      return client.reloadPlugin(pluginId);
    case "require":
      return client.setPluginRequired(pluginId, true);
    case "unrequire":
      return client.setPluginRequired(pluginId, false);
  }
}

export function changePlugin(
  access: PluginHostAccess,
  {
    pluginId,
    serverIds,
    change,
  }: { pluginId: string; serverIds: readonly string[]; change: PluginChange },
): Promise<HostOutcome[]> {
  return changeOnHosts(pluginId, change, serverIds, async (serverId) => {
    const plugin = await requestChange(requireClient(access, serverId), pluginId, change);
    writePlugin(access, serverId, plugin);
    return plugin;
  });
}

export function removePlugin(
  access: PluginHostAccess,
  { pluginId, serverIds }: { pluginId: string; serverIds: readonly string[] },
): Promise<HostOutcome[]> {
  return changeOnHosts(pluginId, "remove", serverIds, async (serverId) => {
    await requireClient(access, serverId).removePlugin(pluginId);
    access.queryClient.setQueryData<PluginListItem[]>(pluginListQueryKey(serverId), (plugins) =>
      plugins?.filter((candidate) => candidate.id !== pluginId),
    );
    return undefined;
  });
}
