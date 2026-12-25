import { router, type Href } from "expo-router";
import { navigateToLastWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  buildClientHostSettingsRoute,
  buildNewWorkspaceRoute,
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
  presentSettingsSidebarVisit,
} from "@/navigation/settings-presentation/session";

export interface OpenSettingsFromSidebarDeps {
  push?: (route: Href) => void;
  dismissTo?: (route: Href) => void;
}

export function openSettingsFromSidebar(
  input: {
    workspace: ActiveWorkspaceSelection | null;
    isCompact: boolean;
    currentPathname?: string | null;
    route?: Href;
  },
  deps?: OpenSettingsFromSidebarDeps,
): void {
  const panels = usePanelStore.getState();
  const targetRoute = input.route ?? buildSettingsRoute();
  const targetPathname = typeof targetRoute === "string" ? targetRoute : targetRoute.pathname;
  if (input.isCompact && panels.mobilePanel.target === "agent-list") {
    if (input.currentPathname === targetPathname) {
      presentSettingsSidebarVisit();
      panels.showMobileAgent();
      return;
    }
    if (
      targetPathname === buildSettingsRoute() &&
      input.currentPathname?.startsWith("/settings/")
    ) {
      presentSettingsSidebarVisit();
      panels.showMobileAgent();
      const dismissTo = deps?.dismissTo ?? ((route: Href) => router.dismissTo(route));
      dismissTo(targetRoute);
      return;
    }
    beginSettingsSidebarVisit(input.workspace);
  } else {
    panels.showMobileAgent();
  }
  const push = deps?.push ?? ((route: Href) => router.push(route));
  push(targetRoute);
}

export type SettingsView =
  | { kind: "root" }
  | { kind: "section"; section: SettingsSectionSlug }
  | { kind: "clientHost"; serverId: string }
  /** Plugins has its own screen outside Settings. */
  | { kind: "host"; serverId: string; section: Exclude<HostSectionSlug, "plugins"> }
  | { kind: "project"; serverId: string; projectId: string }
  | { kind: "provider"; serverId: string; providerId: string };

export function openHostOverview(serverId: string): void {
  router.push(buildSettingsHostSectionRoute(serverId, "daemon"));
}

export function openClientHostSettings(serverId: string): void {
  router.push(buildClientHostSettingsRoute(serverId));
}

/**
 * `replacesOpenProject` is for switching projects while the list is beside the page, as for
 * providers below.
 */
export function openProjectSettings(
  serverId: string,
  projectId: string,
  { replacesOpenProject = false }: { replacesOpenProject?: boolean } = {},
): void {
  if (replacesOpenProject) {
    router.setParams({ projectId });
    return;
  }
  router.push(buildProjectSettingsRoute(serverId, projectId));
}

/**
 * `replacesOpenProvider` is for switching providers while the list is beside the page: the switch
 * takes the current history step, so Back still returns to where the user was before the first one.
 */
export function openProviderSettings(
  serverId: string,
  providerId: string,
  { replacesOpenProvider = false }: { replacesOpenProvider?: boolean } = {},
): void {
  if (replacesOpenProvider) {
    router.setParams({ providerId });
    return;
  }
  router.push(buildProviderSettingsRoute(serverId, providerId));
}

/** Leaves a settings page about a removed host for the list of hosts. */
export function leaveRemovedHostSettings({ isCompact }: { isCompact: boolean }): void {
  const target = buildSettingsSectionRoute("hosts");
  if (isCompact) {
    router.dismissTo(target);
  } else {
    router.replace(target);
  }
}

export interface ReturnFromSettingsDeps {
  canOpenSidebar: boolean;
  openSidebar: () => void;
  navigateToLastWorkspace: () => boolean;
  canDismiss: () => boolean;
  dismissAll: () => void;
  replace: (route: Href) => void;
  dismissTo: (route: Href) => void;
}

const DEFAULT_RETURN_FROM_SETTINGS_DEPS: ReturnFromSettingsDeps = {
  canOpenSidebar: false,
  openSidebar: () => usePanelStore.getState().showMobileAgentList(),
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
    if (resolved.canOpenSidebar) {
      resolved.openSidebar();
      return;
    }
    if (!resolved.navigateToLastWorkspace()) {
      // Detail pages such as a provider's page are pushed onto Settings; replacing only the top
      // entry would leave the rest of Settings mounted underneath.
      if (resolved.canDismiss()) resolved.dismissAll();
      resolved.replace(buildNewWorkspaceRoute());
    }
    return;
  }

  resolved.dismissTo(resolveSettingsParentRoute(view));
}
