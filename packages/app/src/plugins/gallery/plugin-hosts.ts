import type { PluginListItem, PluginUpdatePreview } from "@getpaseo/protocol/messages";
import { formatPluginIdentity } from "@getpaseo/protocol/plugin-source-reference";
import { installedListingId } from "./listing";
import type { PluginOperation, PluginOperationKind } from "./operations";

/**
 * `unsupported` hosts are connected but too old to manage plugins, and `failed` ones are connected
 * but did not answer with their plugins. Only a `ready` host's plugins are known.
 */
export type PluginHostState =
  | "connecting"
  | "loading"
  | "ready"
  | "failed"
  | "unsupported"
  | "offline";

/** A plugin as one host has it. */
export interface PluginCopy {
  plugin: PluginListItem;
  /** The newer reviewed version, when there is one this account can apply. */
  update?: PluginUpdatePreview;
  /** Why it is not running, on the host or in this app. Empty when the host gave no reason. */
  error?: string;
  /** Its app code is declined on this device. */
  blocked: boolean;
}

/** How a plugin runs in this app: its evaluation error, and whether its code is declined. */
export interface PluginClientState {
  error?: string;
  declined: boolean;
}

/**
 * A host's plugin as this account can act on it. Previews can outlive the right to apply them, so
 * without `canManage` there is no update.
 */
export function pluginCopy(
  plugin: PluginListItem,
  previews: readonly PluginUpdatePreview[],
  client: PluginClientState | undefined,
  canManage: boolean,
): PluginCopy {
  const error = client?.error ?? plugin.error ?? (plugin.status === "failed" ? "" : undefined);
  const update = canManage
    ? previews.find((preview) => preview.id === plugin.id && preview.outcome === "update")
    : undefined;
  return {
    plugin,
    update,
    error,
    blocked: error === undefined && plugin.enabled && client?.declined === true,
  };
}

export interface PluginHost {
  serverId: string;
  label: string;
  state: PluginHostState;
  /** Why the state is `failed`. */
  error?: string;
  /** The host's switch for all its plugins. Unknown until its settings are read. */
  pluginsEnabled?: boolean;
  /** Installing, switching, updating and removing its plugins. Without it they can only be read. */
  canManage: boolean;
  /** What the host can install: directory listings, and sources such as a Git URL. */
  installs: { listings: boolean; sources: boolean };
  /** The host's last answer, kept while it reconnects. Only a ready host's is current. */
  copies: readonly PluginCopy[];
}

export interface HostCopy extends PluginCopy {
  host: PluginHost;
}

/** One plugin and every ready host that has it. */
export interface PluginAcrossHosts {
  id: string;
  /** The first host's copy; stands for the plugin where the hosts do not differ. */
  plugin: PluginListItem;
  listingId?: string;
  /** What to install to get it on another host. Absent for a local folder. */
  source?: string;
  copies: readonly HostCopy[];
  /** The copies with a newer reviewed version. Everything that counts or applies updates reads this. */
  outdated: readonly HostCopy[];
}

/** What the screen shows: every host together, or one. */
export type PluginScope = { kind: "all" } | { kind: "host"; host: PluginHost };

const ALL: PluginScope = { kind: "all" };

/**
 * The chosen host while it is still configured, or every host. One configured host is always shown
 * on its own, so nothing about hosts appears.
 */
export function resolvePluginScope(
  hosts: readonly PluginHost[],
  chosen: string | null,
): PluginScope {
  const host = hosts.length === 1 ? hosts[0] : hosts.find((item) => item.serverId === chosen);
  return host ? { kind: "host", host } : ALL;
}

export function connectedHosts(hosts: readonly PluginHost[]): PluginHost[] {
  return hosts.filter((host) => host.state !== "offline" && host.state !== "connecting");
}

export function readyHosts(hosts: readonly PluginHost[]): PluginHost[] {
  return hosts.filter((host) => host.state === "ready");
}

export function manageableHosts(hosts: readonly PluginHost[]): PluginHost[] {
  return hosts.filter((host) => host.canManage);
}

/** Its plugins are still on their way. */
export function hostIsLoading(host: PluginHost): boolean {
  return host.state === "connecting" || host.state === "loading";
}

/** False while the first answers are on their way, so the screen does not open on half a list. */
export function hostsHaveSettled(hosts: readonly PluginHost[]): boolean {
  if (hosts.some((host) => host.state === "loading")) return false;
  return (
    hosts.some((host) => host.state === "ready") ||
    hosts.every((host) => host.state !== "connecting")
  );
}

/**
 * The host to read the directory through. A host can point at its own registry, so the shown host
 * answers for itself; otherwise the first one that can. Reading it takes the right to manage.
 */
export function directoryHost(
  hosts: readonly PluginHost[],
  scope: PluginScope,
): PluginHost | undefined {
  const ready = manageableHosts(readyHosts(scope.kind === "host" ? [scope.host, ...hosts] : hosts));
  return ready.find((host) => host.installs.listings) ?? ready[0];
}

/** The hosts to read directories through. Reading one takes the right to manage the host. */
export function directoryHosts(hosts: readonly PluginHost[]): PluginHost[] {
  return manageableHosts(readyHosts(hosts)).filter((host) => host.installs.listings);
}

/** One host's copy of a plugin. Known while the host reconnects. */
function findCopy(host: PluginHost, pluginId: string): HostCopy | undefined {
  const copy = host.copies.find(({ plugin }) => plugin.id === pluginId);
  return copy && { ...copy, host };
}

function pluginSource(plugin: PluginListItem): string | undefined {
  const identity = plugin.installation?.identity;
  if (!identity || identity.kind === "directory") return undefined;
  return installedListingId(plugin) ?? formatPluginIdentity(identity);
}

function sortName(entry: PluginAcrossHosts): string {
  return entry.plugin.name ?? entry.id;
}

function acrossHosts(copies: readonly HostCopy[]): PluginAcrossHosts {
  const listed = copies.find((copy) => installedListingId(copy.plugin));
  const installable = listed ?? copies.find((copy) => pluginSource(copy.plugin));
  const { plugin } = copies[0]!;
  return {
    id: plugin.id,
    plugin,
    listingId: listed && installedListingId(listed.plugin),
    source: installable && pluginSource(installable.plugin),
    copies,
    outdated: copies.filter((copy) => copy.update),
  };
}

/** Every plugin on the ready hosts once, by name. */
export function pluginsAcrossHosts(hosts: readonly PluginHost[]): PluginAcrossHosts[] {
  const copiesById = new Map<string, HostCopy[]>();
  for (const host of readyHosts(hosts)) {
    for (const copy of host.copies) {
      const copies = copiesById.get(copy.plugin.id) ?? [];
      copies.push({ ...copy, host });
      copiesById.set(copy.plugin.id, copies);
    }
  }
  return [...copiesById.values()]
    .map(acrossHosts)
    .sort((left, right) => sortName(left).localeCompare(sortName(right)));
}

/** Which plugin a page is for: one installed on a host, or one listed in the directory. */
export type PluginSubject =
  | { kind: "installed"; serverId: string; pluginId: string }
  /** `serverId` is the host whose directory the link came from. */
  | { kind: "listing"; listingId: string; serverId?: string };

/** The hosts, and every plugin on them by plugin and by listing. */
export interface HostPlugins {
  hosts: readonly PluginHost[];
  /** Every plugin on every ready host. */
  plugins: readonly PluginAcrossHosts[];
  /** The same plugins by the directory listing they came from. */
  byListing: ReadonlyMap<string, PluginAcrossHosts>;
}

export function hostPlugins(hosts: readonly PluginHost[]): HostPlugins {
  const plugins = pluginsAcrossHosts(hosts);
  const byListing = new Map(
    plugins.flatMap((entry) => (entry.listingId ? [[entry.listingId, entry] as const] : [])),
  );
  return { hosts, plugins, byListing };
}

/**
 * The plugin a page is for, on every ready host that has it. A link names one host, which can be
 * offline or have lost the plugin since: then the other hosts' copies answer, and without any, the
 * copy last seen on that host. Undefined when it is installed nowhere.
 */
export function findPlugin(
  { hosts, plugins, byListing }: HostPlugins,
  subject: PluginSubject,
): PluginAcrossHosts | undefined {
  if (subject.kind === "listing") return byListing.get(subject.listingId);
  const { pluginId, serverId } = subject;
  const host = hosts.find((item) => item.serverId === serverId);
  const lastSeen = host && findCopy(host, pluginId);
  return plugins.find((entry) => entry.id === pluginId) ?? (lastSeen && acrossHosts([lastSeen]));
}

/** What can be installed: a directory listing, or a source from another host's copy. */
export interface InstallablePlugin {
  /** Set for a directory listing; the host resolves it through the registry. */
  listingId?: string;
  source?: string;
}

/**
 * What stops an install on a connected host: it did not answer with its plugins, it needs an
 * update, the plugin is a local folder on another host's disk, or this account cannot manage it.
 */
export type InstallObstacle = "failed" | "unsupported" | "local" | "permission";

export type InstallHostState = "installed" | "available" | "offline" | InstallObstacle;

/** Whether a host that lacks a plugin can install it, or what stops it. */
function installEligibility(
  host: PluginHost,
  { listingId, source }: InstallablePlugin,
): Exclude<InstallHostState, "installed"> {
  if (host.state === "failed" || host.state === "unsupported") return host.state;
  if (host.state !== "ready") return "offline";
  if (!source) return "local";
  if (!host.canManage) return "permission";
  const supported = listingId ? host.installs.listings : host.installs.sources;
  return supported ? "available" : "unsupported";
}

/** Where a plugin stands on one host, before installing it there. */
export function installHostState(
  host: PluginHost,
  installable: InstallablePlugin,
  entry: PluginAcrossHosts | undefined,
): InstallHostState {
  const installed = entry?.copies.some((copy) => copy.host.serverId === host.serverId);
  return installed ? "installed" : installEligibility(host, installable);
}

/**
 * The hosts an install starts with: the shown one, or every host that lacks the plugin. When it
 * failed on a shown host this is a retry, which starts with only the hosts that failed. Those can
 * all be offline by then, and it starts with none: the others were left out the first time.
 */
export function defaultInstallHosts({
  hosts,
  scope,
  installable,
  entry,
  failedOn = [],
}: {
  hosts: readonly PluginHost[];
  scope: PluginScope;
  installable: InstallablePlugin;
  entry: PluginAcrossHosts | undefined;
  failedOn?: readonly string[];
}): string[] {
  const shown = (scope.kind === "host" ? [scope.host] : hosts).map((host) => host.serverId);
  const wanted = shown.some((serverId) => failedOn.includes(serverId)) ? failedOn : shown;
  return hosts
    .filter((host) => installHostState(host, installable, entry) === "available")
    .map((host) => host.serverId)
    .filter((serverId) => wanted.includes(serverId));
}

/** Plugins the host lacks and could install from where another host got them. */
export function pluginsOnOtherHosts(
  plugins: readonly PluginAcrossHosts[],
  host: PluginHost,
): PluginAcrossHosts[] {
  return plugins.filter((entry) => installHostState(host, entry, entry) === "available");
}

/** The hosts where a plugin is not running normally, to name on its row. */
export function pluginExceptions(entry: PluginAcrossHosts) {
  const failed = entry.copies.filter((copy) => copy.error !== undefined);
  const disabled = entry.copies.filter((copy) => copy.error === undefined && !copy.plugin.enabled);
  return {
    failed: failed.map((copy) => copy.host),
    disabled: disabled.map((copy) => copy.host),
    disabledEverywhere: disabled.length === entry.copies.length,
  };
}

/**
 * What a host's row says about a plugin, and the one control it ends with: its actions once it is
 * installed, Install where it can be, or nothing.
 */
export type PluginHostRow =
  | { kind: "changing"; change: PluginOperationKind }
  | {
      kind: "installed";
      copy: HostCopy;
      state: "failed" | "blocked" | "disabled" | "outdated" | "enabled";
    }
  | { kind: "installable"; retry: boolean }
  | { kind: "notInstallable"; reason: InstallObstacle }
  | { kind: "offline" };

/** A connected host's row. */
export type OnlineHostRow = Exclude<PluginHostRow, { kind: "offline" }>;

/** A plugin to show on every host, installed on some of them or on none yet. */
export interface PluginOnHosts extends InstallablePlugin {
  copies: readonly HostCopy[];
}

export function pluginHostRow(
  host: PluginHost,
  entry: PluginOnHosts,
  operation: PluginOperation | undefined,
): PluginHostRow {
  if (operation?.status === "running") return { kind: "changing", change: operation.kind };
  const copy = entry.copies.find((item) => item.host.serverId === host.serverId);
  if (copy?.host.state === "ready") return { kind: "installed", copy, state: copyState(copy) };
  const state = installEligibility(host, entry);
  if (state === "available") return { kind: "installable", retry: operation?.status === "failed" };
  if (state === "offline") return { kind: "offline" };
  return { kind: "notInstallable", reason: state };
}

/** What stops the plugin comes before its update, which can wait. */
function copyState(copy: HostCopy) {
  if (copy.error !== undefined) return "failed";
  if (copy.blocked) return "blocked";
  if (!copy.plugin.enabled) return "disabled";
  return copy.update ? "outdated" : "enabled";
}

/** What went wrong on which hosts, one line per error. One configured host is not named. */
export function describeHostFailures(
  failures: readonly { serverId: string; error: string }[],
  hosts: readonly PluginHost[],
): string {
  if (hosts.length === 1) return failures[0]?.error ?? "";
  const labelsByError = new Map<string, string[]>();
  for (const { serverId, error } of failures) {
    const label = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
    labelsByError.set(error, [...(labelsByError.get(error) ?? []), label]);
  }
  return [...labelsByError].map(([error, labels]) => `${labels.join(", ")}: ${error}`).join("\n");
}
