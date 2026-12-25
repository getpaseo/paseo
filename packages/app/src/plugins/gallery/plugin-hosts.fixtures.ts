import type { PluginListItem, PluginUpdatePreview } from "@getpaseo/protocol/messages";
import type { PluginCopy, PluginHost } from "./plugin-hosts";

function npmIdentity(id: string) {
  return {
    kind: "npm" as const,
    packageName: `@${id}`,
    pluginPath: ".",
    registry: { id, url: "https://plugins.example.com" },
  };
}

/** A plugin installed from the directory listing with the same ID. */
export function listedPlugin(id: string, overrides: Partial<PluginListItem> = {}): PluginListItem {
  return {
    id,
    name: id.split("/")[1] ?? id,
    path: `/plugins/${id}`,
    enabled: true,
    status: "running",
    installation: { identity: npmIdentity(id), currentRevision: "1.0.0" },
    ...overrides,
  };
}

/** A plugin running from a folder on its host. */
export function localPlugin(id: string): PluginListItem {
  return { id, name: id, path: `/work/${id}`, enabled: true, status: "running" };
}

export function copyOf(plugin: PluginListItem, overrides: Partial<PluginCopy> = {}): PluginCopy {
  return { plugin, blocked: false, ...overrides };
}

/** A connected host this account owns and that can install anything, unless told otherwise. */
export function pluginHost(
  serverId: string,
  copies: PluginCopy[] = [],
  overrides: Partial<PluginHost> = {},
): PluginHost {
  return {
    serverId,
    label: serverId,
    state: "ready",
    canManage: true,
    installs: { listings: true, sources: true },
    copies,
    ...overrides,
  };
}

/** A reviewed update from 1.0.0 to 1.1.0. */
export function updateFor(id: string) {
  const target = {
    kind: "npm" as const,
    version: "1.1.0",
    resolved: "https://registry.example.com/plugin.tgz",
    integrity: "sha512-example",
  };
  return {
    id,
    outcome: "update",
    links: [],
    target,
    proposal: {
      id,
      expected: {
        identity: npmIdentity(id),
        installationRoot: `/plugins/${id}`,
        revision: "1.0.0",
      },
      target,
    },
  } satisfies PluginUpdatePreview;
}
