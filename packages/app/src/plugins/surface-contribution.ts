import type { PluginScreenLocation, PluginScreenParams } from "@getpaseo/plugin/client";
import {
  parsePluginScreenParams,
  parsePluginSurfaceRoute,
  pluginScreenParamsFromRoute,
} from "./routes";
import type { PluginExecutionDecision } from "./execution-approval";
import type { InstalledPlugin } from "./types";
import type { PluginCatalogStatus } from "./registry";
import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";

export type PluginSurfacePlaceholderStatus = "loading" | "offline" | "error" | "unavailable";

interface PluginSurfacePlaceholderInput {
  connectionStatus: HostRuntimeConnectionStatus;
  catalogStatus: PluginCatalogStatus;
}

export function resolvePluginSurfacePlaceholder({
  connectionStatus,
  catalogStatus,
}: PluginSurfacePlaceholderInput): PluginSurfacePlaceholderStatus {
  if (connectionStatus === "offline" || connectionStatus === "error") return "offline";
  if (connectionStatus !== "online") return "loading";
  if (catalogStatus === "loading") return "loading";
  if (catalogStatus === "error") return "error";
  return "unavailable";
}

export type PluginSurfaceContributionIdentity =
  | { kind: "sidebar"; id: string }
  | { kind: "surface"; id: string };

/**
 * A `sidebar` identity is a legacy `addSidebarItem` route: it resolves to that item and its screen,
 * or, once the plugin has moved that item to `addScreen` under the same id, to that screen.
 */
export function resolvePluginSurfaceContribution(
  plugin: InstalledPlugin | null,
  identity: PluginSurfaceContributionIdentity | null,
): {
  sidebarItem: InstalledPlugin["legacySidebarItems"][number] | null;
  surface: InstalledPlugin["surfaces"][number] | null;
} {
  if (!identity || !plugin) return { sidebarItem: null, surface: null };
  const sidebarItem =
    identity.kind === "sidebar"
      ? (plugin.legacySidebarItems.find((contribution) => contribution.id === identity.id) ?? null)
      : null;
  const surfaceId = sidebarItem ? sidebarItem.surface : identity.id;
  const surface = surfaceId
    ? (plugin.surfaces.find((contribution) => contribution.id === surfaceId) ?? null)
    : null;
  return { sidebarItem, surface };
}

/**
 * The screen header's title. A legacy `addSidebarItem` pointing at the screen lends its title, as
 * before screens had one. A title function that throws or returns an empty string falls back to the
 * screen id, so a bad title never takes the screen down.
 */
export function resolvePluginScreenTitle(
  screen: InstalledPlugin["surfaces"][number],
  legacySidebarItem: InstalledPlugin["legacySidebarItems"][number] | null,
  params: PluginScreenParams,
  resolve: (text: import("@getpaseo/plugin/client").PluginText) => string,
): string {
  if (legacySidebarItem) return resolve(legacySidebarItem.title);
  if (typeof screen.title !== "function") return resolve(screen.title);
  try {
    const title = resolve(screen.title(params));
    if (typeof title === "string" && title.trim()) return title.trim();
  } catch (error) {
    console.warn(`[Plugins] Screen ${screen.id} title failed`, error);
  }
  return screen.id;
}

/**
 * The installation's screen open at `pathname` with the route's search params, or null when the
 * route shows anything else.
 */
export function currentPluginScreen(
  plugin: InstalledPlugin,
  pathname: string,
  routeParams: Readonly<Record<string, unknown>>,
): PluginScreenLocation | null {
  const route = parsePluginSurfaceRoute(pathname);
  if (!route || route.serverId !== plugin.serverId || route.pluginId !== plugin.id) return null;
  const screenId = resolvePluginSurfaceContribution(plugin, route.identity).surface?.id;
  return screenId ? { screenId, params: pluginScreenParamsFromRoute(routeParams) } : null;
}

/** Checks an `openScreen` input against the installation's screens. Throws when it is invalid. */
export function parsePluginOpenScreenInput(
  plugin: InstalledPlugin,
  input: unknown,
): PluginScreenLocation {
  if (typeof input !== "object" || input === null || !("screenId" in input)) {
    throw new Error("openScreen takes { screenId, params? }");
  }
  const { screenId } = input;
  if (typeof screenId !== "string" || !plugin.surfaces.some((surface) => surface.id === screenId)) {
    throw new Error(`Plugin screen is unavailable: ${String(screenId)}`);
  }
  const params = "params" in input ? input.params : undefined;
  return { screenId, params: parsePluginScreenParams(params) };
}

export interface PluginSurfaceContributionHostInput {
  installations: readonly InstalledPlugin[];
  pluginId: string;
  identity: PluginSurfaceContributionIdentity;
  /** Hosts whose latest catalog has a compatible client bundle for `pluginId`. */
  runnableClientServerIds: readonly string[];
  /** Active execution decision on this device for `(serverId, pluginId)`. */
  getExecutionDecision: (serverId: string, pluginId: string) => PluginExecutionDecision | null;
}

export function getPluginSurfaceContributionServerIds({
  installations,
  pluginId,
  identity,
  runnableClientServerIds,
  getExecutionDecision,
}: PluginSurfaceContributionHostInput): string[] {
  const pluginInstallations = installations.filter((installation) => installation.id === pluginId);
  const evaluatedServerIds = new Set(
    pluginInstallations.map((installation) => installation.serverId),
  );
  const serverIds = pluginInstallations
    .filter(
      (installation) => resolvePluginSurfaceContribution(installation, identity).surface !== null,
    )
    .map((installation) => installation.serverId);
  const seen = new Set(serverIds);
  for (const serverId of runnableClientServerIds) {
    if (
      !evaluatedServerIds.has(serverId) &&
      !seen.has(serverId) &&
      getExecutionDecision(serverId, pluginId) === "declined"
    ) {
      seen.add(serverId);
      serverIds.push(serverId);
    }
  }
  return serverIds;
}
