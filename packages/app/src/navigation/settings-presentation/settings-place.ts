import {
  buildSettingsHostSectionRoute,
  buildSettingsSectionRoute,
  isHostSectionSlug,
  isSettingsSectionSlug,
} from "@/utils/host-routes";

export interface SettingsPlace {
  pathname: string;
  /** The host the path is about, or null for the app's own pages. */
  serverId: string | null;
  /** The page's name in the path. */
  section: string;
  /** Whether the path can be opened again later. Redirects and a new, unsaved item cannot. */
  isPage: boolean;
}

/** The host whose pages the rail shows. At rest, a lone host shows its pages. */
export type RailHost =
  | { kind: "at-rest" }
  | { kind: "open"; serverId: string }
  | { kind: "closed" };

export const RAIL_AT_REST: RailHost = { kind: "at-rest" };

const APP_PATH = /^\/settings\/([^/]+)$/;
const HOST_PATH = /^\/settings\/hosts\/([^/]+)(?:\/([^/]+))?/;

export function parseSettingsPlace(pathname: string): SettingsPlace {
  const host = HOST_PATH.exec(pathname);
  if (host) {
    const section = host[2] ?? "";
    return {
      pathname,
      serverId: decodeURIComponent(host[1]),
      section,
      // Plugins has its own screen outside Settings.
      isPage: isHostSectionSlug(section) && section !== "plugins",
    };
  }
  const section = APP_PATH.exec(pathname)?.[1] ?? "";
  return { pathname, serverId: null, section, isPage: isSettingsSectionSlug(section) };
}

/** Offline, a host opens only on what this app itself keeps about it. */
export function isHostPageAvailable(section: string, isHostOffline: boolean): boolean {
  return !isHostOffline || section === "connection";
}

export function isAppPageAvailable(section: string, hasKeyboard: boolean): boolean {
  return section !== "shortcuts" || hasKeyboard;
}

type SavedHosts = readonly { serverId: string }[];

function isSaved(hosts: SavedHosts, serverId: string): boolean {
  return hosts.some((host) => host.serverId === serverId);
}

/** The host open in the rail, or null while every host is closed. */
export function resolveRailHost(railHost: RailHost, hosts: SavedHosts): string | null {
  if (railHost.kind === "closed") return null;
  if (railHost.kind === "open" && isSaved(hosts, railHost.serverId)) return railHost.serverId;
  return hosts.length === 1 ? hosts[0].serverId : null;
}

/** Where a wide window opens Settings: the last page, or the nearest one that still opens. */
export function resolveSettingsEntryRoute(input: {
  lastPage: string | null;
  hosts: SavedHosts;
  /** Whether the host of the last page is offline. */
  isHostOffline: boolean;
  hasKeyboard: boolean;
}): string {
  const general = buildSettingsSectionRoute("general");
  if (input.lastPage === null) return general;
  const { pathname, serverId, section } = parseSettingsPlace(input.lastPage);
  if (serverId === null) return isAppPageAvailable(section, input.hasKeyboard) ? pathname : general;
  if (!isSaved(input.hosts, serverId)) return general;
  return isHostPageAvailable(section, input.isHostOffline)
    ? pathname
    : buildSettingsHostSectionRoute(serverId, "connection");
}

/** Where a host opens from the rail: its last page, if that still opens. */
export function resolveHostEntryRoute(input: {
  serverId: string;
  lastHostPages: Readonly<Record<string, string>>;
  isOffline: boolean;
}): string {
  const lastPage = input.lastHostPages[input.serverId];
  if (lastPage && isHostPageAvailable(parseSettingsPlace(lastPage).section, input.isOffline)) {
    return lastPage;
  }
  return buildSettingsHostSectionRoute(input.serverId, "connection");
}
