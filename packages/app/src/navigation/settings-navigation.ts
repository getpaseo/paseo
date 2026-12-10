import { router, type Href } from "expo-router";
import {
  navigateToWorkspace,
  navigateToLastWorkspace,
} from "@/stores/navigation-active-workspace-store";
import {
  buildClientHostSettingsRoute,
  buildOpenProjectRoute,
  buildProjectSettingsRoute,
  buildProjectsSettingsRoute,
  buildProviderSettingsRoute,
  buildSettingsHostSectionRoute,
  buildSettingsRoute,
  buildSettingsSectionRoute,
  type HostSectionSlug,
  type SettingsSectionSlug,
} from "@/utils/host-routes";

import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { usePanelStore } from "@/stores/panel-store";
import {
  beginSettingsSidebarVisit,
  requestSettingsSidebarClose,
} from "@/navigation/settings-presentation/session";

export interface OpenSettingsFromSidebarDeps {
  push?: (route: Href) => void;
}

export function openSettingsFromSidebar(
  input: {
    workspace: ActiveWorkspaceSelection | null;
    isCompact: boolean;
    route?: Href;
  },
  deps?: OpenSettingsFromSidebarDeps,
): void {
  const panels = usePanelStore.getState();
  if (input.isCompact && input.workspace && panels.mobilePanel.target === "agent-list") {
    beginSettingsSidebarVisit(input.workspace);
  } else {
    panels.showMobileAgent();
  }
  const push = deps?.push ?? ((route: Href) => router.push(route));
  push(input.route ?? buildSettingsRoute());
}

export type SettingsView =
  | { kind: "plugin"; serverId: string; pluginId: string; screenId?: string }
  | { kind: "pluginListing"; serverId: string; listingId: string }
  | { kind: "root" }
  | { kind: "section"; section: SettingsSectionSlug }
  | { kind: "clientHost"; serverId: string }
  | { kind: "host"; serverId: string; section: HostSectionSlug }
  | { kind: "project"; serverId: string; projectId: string }
  | { kind: "provider"; serverId: string; providerId: string };

export function openHostOverview(serverId: string): void {
  router.push(buildSettingsHostSectionRoute(serverId, "daemon"));
}

export function openClientHostSettings(serverId: string): void {
  router.push(buildClientHostSettingsRoute(serverId));
}

export function openProjectSettings(serverId: string, projectId: string): void {
  router.push(buildProjectSettingsRoute(serverId, projectId));
}

export function openProviderSettings(serverId: string, providerId: string): void {
  router.push(buildProviderSettingsRoute(serverId, providerId));
}

export interface ReturnFromSettingsDeps {
  navigateToOrigin: (destination: ActiveWorkspaceSelection) => void;
  navigateToLastWorkspace: () => boolean;
  canDismiss: () => boolean;
  dismissAll: () => void;
  replace: (route: Href) => void;
  dismissTo: (route: Href) => void;
}

const DEFAULT_RETURN_FROM_SETTINGS_DEPS: ReturnFromSettingsDeps = {
  navigateToOrigin: (destination) =>
    navigateToWorkspace({
      serverId: destination.serverId,
      workspaceId: destination.workspaceId,
      surface: "sidebar",
    }),
  navigateToLastWorkspace,
  canDismiss: () => router.canDismiss(),
  dismissAll: () => router.dismissAll(),
  replace: (route) => router.replace(route),
  dismissTo: (route) => router.dismissTo(route),
};

function resolveSettingsParentRoute(view: Exclude<SettingsView, { kind: "root" }>): Href {
  switch (view.kind) {
    case "clientHost":
      return buildSettingsSectionRoute("hosts");
    case "plugin":
    case "pluginListing":
      return buildSettingsHostSectionRoute(view.serverId, "plugins");
    case "project":
      return buildProjectsSettingsRoute(view.serverId);
    case "provider":
      return buildSettingsHostSectionRoute(view.serverId, "providers");
    default:
      return buildSettingsRoute();
  }
}

export function returnFromSettings(
  view: SettingsView,
  deps?: Partial<ReturnFromSettingsDeps>,
): void {
  const resolved = deps
    ? { ...DEFAULT_RETURN_FROM_SETTINGS_DEPS, ...deps }
    : DEFAULT_RETURN_FROM_SETTINGS_DEPS;
  if (view.kind === "root") {
    const close = requestSettingsSidebarClose();
    if (close.kind === "closing") return;
    if (close.kind === "complete") {
      resolved.navigateToOrigin(close.destination);
      return;
    }
    if (!resolved.navigateToLastWorkspace()) {
      // Detail pages such as a plugin's page are pushed onto Settings; replacing only the top
      // entry would leave the rest of Settings mounted underneath.
      if (resolved.canDismiss()) resolved.dismissAll();
      resolved.replace(buildOpenProjectRoute());
    }
    return;
  }

  resolved.dismissTo(resolveSettingsParentRoute(view));
}
