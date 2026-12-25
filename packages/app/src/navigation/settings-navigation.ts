import { router, type Href } from "expo-router";
import { navigateToLastWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  buildAgentProfileSettingsRoute,
  buildClientHostSettingsRoute,
  buildNewWorkspaceRoute,
  buildProjectSettingsRoute,
  buildProviderSettingsRoute,
  buildSettingsHostSectionRoute,
  buildSettingsRoute,
  buildSettingsSectionRoute,
  NEW_AGENT_PROFILE_ROUTE_ID,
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
  | { kind: "provider"; serverId: string; providerId: string }
  /** A null `profileId` is the page for a new profile. */
  | { kind: "agentProfile"; serverId: string; profileId: string | null };

/** The list each kind of item page came from. */
const ITEM_LIST_SECTIONS = {
  project: "projects",
  provider: "providers",
  agentProfile: "agent-profiles",
} as const;

/** The host section a view is in. An open item's page is in its list's section. */
export function hostSectionOf(view: SettingsView): HostSectionSlug | null {
  switch (view.kind) {
    case "host":
      return view.section;
    case "project":
    case "provider":
    case "agentProfile":
      return ITEM_LIST_SECTIONS[view.kind];
    default:
      return null;
  }
}

export function openHostOverview(serverId: string): void {
  router.push(buildSettingsHostSectionRoute(serverId, "daemon"));
}

export function openClientHostSettings(serverId: string): void {
  router.push(buildClientHostSettingsRoute(serverId));
}

export interface SettingsItemOptions {
  /**
   * For switching items while the list is beside the page: the switch takes the current history
   * step, so Back still returns to where the user was before the first one.
   */
  replacesOpenItem?: boolean;
}

/** `params` are the route's own, for changing the item without adding a history step. */
function openSettingsItem(
  route: Href,
  params: Record<string, string>,
  { replacesOpenItem = false }: SettingsItemOptions,
): void {
  if (replacesOpenItem) {
    router.setParams(params);
    return;
  }
  router.push(route);
}

export function openProjectSettings(
  serverId: string,
  projectId: string,
  options: SettingsItemOptions = {},
): void {
  openSettingsItem(buildProjectSettingsRoute(serverId, projectId), { projectId }, options);
}

export function openProviderSettings(
  serverId: string,
  providerId: string,
  options: SettingsItemOptions = {},
): void {
  openSettingsItem(buildProviderSettingsRoute(serverId, providerId), { providerId }, options);
}

/** A null `profileId` opens the page for a new profile. */
export function openAgentProfileSettings(
  serverId: string,
  profileId: string | null,
  options: SettingsItemOptions = {},
): void {
  openSettingsItem(
    buildAgentProfileSettingsRoute(serverId, profileId),
    { profileId: profileId ?? NEW_AGENT_PROFILE_ROUTE_ID },
    options,
  );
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
    case "provider":
    case "agentProfile":
      return buildSettingsHostSectionRoute(view.serverId, ITEM_LIST_SECTIONS[view.kind]);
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
