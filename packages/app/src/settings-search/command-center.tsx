import { useCallback, useMemo } from "react";
import { router, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import type { CommandCenterContribution } from "@/command-center/contributions";
import { getCommandCenterIcon } from "@/command-center/icon";
import { useCommandCenterActions } from "@/command-center/provider";
import { PINNED_SECTION_BAND } from "@/command-center/results";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import {
  useGetCurrentRouteLocation,
  useRouteLocationSelector,
  type RouteLocation,
} from "@/navigation/route-location";
import { openSettingsFromSidebar } from "@/navigation/settings-navigation";
import {
  getSettingsSidebarWorkspace,
  useSettingsHostSelection,
} from "@/navigation/settings-presentation";
import { useHosts } from "@/runtime/host-runtime";
import { useLastWorkspaceServerId } from "@/stores/navigation-active-workspace-store";
import { orderHostsLocalFirst, resolveActiveHostServerId } from "@/types/host-connection";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";
import { parseSettingsHostServerIdFromPathname } from "@/utils/host-routes";
import { openSettingsSearchItem } from "./open";
import { useSettingsSearchItems } from "./use-settings-search-items";

/** Below Workspaces, so typing "terminal" still leads with the action that creates one. */
const SETTINGS_GROUP_RANK = 3;

interface SettingsRouteHostSlice {
  isSettingsRoute: boolean;
  routeHostServerId: string | null;
}

function selectSettingsRouteHost(location: RouteLocation): SettingsRouteHostSlice {
  return {
    isSettingsRoute: location.isSettingsRoute,
    routeHostServerId: parseSettingsHostServerIdFromPathname(location.pathname),
  };
}

function areSettingsRouteHostSlicesEqual(
  left: SettingsRouteHostSlice,
  right: SettingsRouteHostSlice,
): boolean {
  return (
    left.isSettingsRoute === right.isSettingsRoute &&
    left.routeHostServerId === right.routeHostServerId
  );
}

function useSettingsHostServerId(): string | null {
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const { isSettingsRoute, routeHostServerId } = useRouteLocationSelector(
    selectSettingsRouteHost,
    areSettingsRouteHostSlicesEqual,
  );
  const settingsServerId = useSettingsHostSelection();
  const workspaceServerId = useLastWorkspaceServerId();
  return useMemo(() => {
    // A retained Settings host route can display a host that differs from the sidebar selection.
    if (isSettingsRoute && routeHostServerId !== null) return routeHostServerId;
    return resolveActiveHostServerId({
      selectedServerId: isSettingsRoute ? settingsServerId : workspaceServerId,
      localServerId,
      hosts,
      orderedHosts: orderHostsLocalFirst(hosts, localServerId),
    });
  }, [
    hosts,
    isSettingsRoute,
    localServerId,
    routeHostServerId,
    settingsServerId,
    workspaceServerId,
  ]);
}

/** On a phone the Command Center can be over the sidebar, which has to make way for Settings. */
function useOpenSettingsRoute(): (route: Href) => void {
  const isCompact = useIsCompactFormFactor();
  const getRouteLocation = useGetCurrentRouteLocation();
  return useCallback(
    (route) => {
      const { activeWorkspace, isSettingsRoute, pathname } = getRouteLocation();
      openSettingsFromSidebar(
        {
          workspace: activeWorkspace ?? getSettingsSidebarWorkspace({ isSettingsRoute, isCompact }),
          isCompact,
          currentPathname: pathname,
          route,
        },
        {
          push: (target) => {
            if (pathname === target) return;
            router.navigate(target);
          },
        },
      );
    },
    [getRouteLocation, isCompact],
  );
}

export function SettingsCommandCenterActions() {
  const { t } = useTranslation();
  const serverId = useSettingsHostServerId();
  const items = useSettingsSearchItems(serverId);
  const openRoute = useOpenSettingsRoute();
  const actions = useMemo(
    () =>
      items.map(
        (item, rank): CommandCenterContribution => ({
          id: `setting:${item.id}`,
          group: "settings",
          groupRank: SETTINGS_GROUP_RANK,
          groupBand: PINNED_SECTION_BAND,
          rank,
          keywords: item.keywords,
          visibility: "query",
          run: () => {
            clearCommandCenterFocusRestoreElement();
            openSettingsSearchItem(item, serverId, openRoute);
          },
          presentation: {
            kind: "action",
            title: item.title,
            subtitle: item.pageTitle ?? undefined,
            sectionTitle: t("settings.title"),
            icon: getCommandCenterIcon(item.icon),
          },
        }),
      ),
    [items, openRoute, serverId, t],
  );
  useCommandCenterActions({ sourceId: "settings", enabled: true, actions });
  return null;
}
