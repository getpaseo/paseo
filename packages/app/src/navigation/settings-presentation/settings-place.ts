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
      // Plugins has its own screen outside Settings.
      isPage: isHostSectionSlug(section) && section !== "plugins",
    };
  }
  const section = APP_PATH.exec(pathname)?.[1] ?? "";
  return { pathname, serverId: null, isPage: isSettingsSectionSlug(section) };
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

/** Where a wide window opens Settings: the last page, unless its host is gone. */
export function resolveSettingsEntryRoute(lastPage: string | null, hosts: SavedHosts): string {
  const place = lastPage === null ? null : parseSettingsPlace(lastPage);
  if (!place || (place.serverId !== null && !isSaved(hosts, place.serverId))) {
    return buildSettingsSectionRoute("general");
  }
  return place.pathname;
}

/** Where a host opens from the rail: its last page. Offline, only its connection page works. */
export function resolveHostEntryRoute(input: {
  serverId: string;
  lastHostPages: Readonly<Record<string, string>>;
  isOffline: boolean;
}): string {
  const connection = buildSettingsHostSectionRoute(input.serverId, "connection");
  return input.isOffline ? connection : (input.lastHostPages[input.serverId] ?? connection);
}
