import { useRef } from "react";
import { useRouter } from "expo-router";
import { useActionHandler, useActionRegistry } from "@/actions";
import { getDisplayPlatform, useKeybindings } from "@/keyboard";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import {
  navigateAppVisitHistory,
  observeAppVisitHistoryPathname,
} from "@/navigation/app-visit-history-navigation";
import {
  useGetCurrentRouteLocation,
  useSubscribeRouteLocation,
  type RouteLocation,
} from "@/navigation/route-location";
import { useSettingsCoversWorkspace } from "@/navigation/settings-presentation/covers-workspace";
import {
  navigateToLastWorkspace,
  navigateToWorkspace,
} from "@/stores/navigation-active-workspace-store";
import { triggerWorkspaceSwitcherCycle } from "@/workspace-switcher";
import { type AppShell, createAppShellRuns, returnFromSettings } from "./app-shell-runs";
import { useCoreActionRuns } from "./provider";
import { getWorkspaceSwitcherReleaseModifier } from "./workspace-keys";

export interface PendingWorkspaceJump {
  readonly fromPathname: string;
  readonly target: { readonly serverId: string; readonly workspaceId: string };
}

/**
 * Resolves the workspace keyboard stepping should advance from.
 *
 * Cross-host `POP_TO` updates `h/[serverId].params` before React flushes the nested host stack's
 * `route.state`, so a rapid second `workspace.next`/`previous` before that layout flush still
 * sees the outgoing `fromPathname`. While still on that workspace route, return the bounded
 * `pendingJump` target; clear it once the route commits, changes pathname, or leaves workspace routes.
 */
export function resolveAppShellSelectedWorkspace(input: {
  location: RouteLocation;
  pendingJump: PendingWorkspaceJump | null;
}): {
  readonly selected: { readonly serverId: string; readonly workspaceId: string } | null;
  readonly clearPendingJump: boolean;
} {
  const { location, pendingJump } = input;
  if (!location.isWorkspaceRoute) {
    return { selected: null, clearPendingJump: pendingJump !== null };
  }
  if (pendingJump) {
    if (location.pathname === pendingJump.fromPathname) {
      return { selected: pendingJump.target, clearPendingJump: false };
    }
    return { selected: location.activeWorkspace, clearPendingJump: true };
  }
  return { selected: location.activeWorkspace, clearPendingJump: false };
}

/**
 * Supplies the app shell's `run` for the core actions no screen owns, and
 * takes Escape on desktop Settings.
 */
export function useAppShellActions({
  isMobile,
  toggleAgentList,
  cycleTheme,
}: {
  isMobile: boolean;
  toggleAgentList: () => void;
  cycleTheme: () => void;
}): void {
  const actions = useActionRegistry();
  const bindings = useKeybindings();
  const getRouteLocation = useGetCurrentRouteLocation();
  const router = useRouter();
  const openProjectPicker = useOpenAddProject();
  const pendingJumpRef = useRef<PendingWorkspaceJump | null>(null);

  useSubscribeRouteLocation(({ pathname, activeWorkspace }) => {
    pendingJumpRef.current = null;
    observeAppVisitHistoryPathname(pathname, activeWorkspace);
  });

  const readSelectedWorkspace = () => {
    const resolved = resolveAppShellSelectedWorkspace({
      location: getRouteLocation(),
      pendingJump: pendingJumpRef.current,
    });
    if (resolved.clearPendingJump) {
      pendingJumpRef.current = null;
    }
    return resolved.selected;
  };

  const shell: AppShell = {
    pathname: () => getRouteLocation().pathname,
    isMobile: () => isMobile,
    router: {
      push: (route) => router.push(route as Parameters<typeof router.push>[0]),
      replace: (route) => router.replace(route as Parameters<typeof router.replace>[0]),
      back: () => router.back(),
    },
    selectedWorkspace: readSelectedWorkspace,
    navigateToWorkspace: (target) => {
      const location = getRouteLocation();
      const current = location.activeWorkspace;
      if (
        location.isWorkspaceRoute &&
        (!current ||
          current.serverId !== target.serverId ||
          current.workspaceId !== target.workspaceId)
      ) {
        pendingJumpRef.current = {
          fromPathname: location.pathname,
          target: { serverId: target.serverId, workspaceId: target.workspaceId },
        };
      } else {
        pendingJumpRef.current = null;
      }
      navigateToWorkspace(target);
    },
    navigateToLastWorkspace,
    navigateHistory: (direction) => {
      const { pathname, activeWorkspace } = getRouteLocation();
      navigateAppVisitHistory(direction, pathname, activeWorkspace);
    },
    cycleWorkspaceSwitcher: (delta) => {
      const currentWorkspace = readSelectedWorkspace();
      const releaseModifier = getWorkspaceSwitcherReleaseModifier({
        delta,
        platform: getDisplayPlatform(),
        bindings,
      });
      return triggerWorkspaceSwitcherCycle({ delta, releaseModifier, currentWorkspace });
    },
    openProjectPicker: () => {
      void openProjectPicker();
    },
    toggleAgentList,
    cycleTheme,
    dispatch: (actionId) => actions.dispatch(actionId),
  };

  useCoreActionRuns(createAppShellRuns(shell));

  // Escape on desktop Settings goes back to the workspace. The composers that
  // stay mounted under it take no keys, so this is the only handler left.
  const settingsCoversWorkspace = useSettingsCoversWorkspace();
  useActionHandler("paseo.agent.interrupt", () => returnFromSettings(shell), {
    enabled: settingsCoversWorkspace,
  });
}
