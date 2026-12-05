import { useEffect, useRef } from "react";
import { usePathname, useRouter } from "expo-router";
import { useActionHandler, useActionRegistry, useActionScope } from "@/actions";
import { getDisplayPlatform, useKeybindings } from "@/keyboard";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import {
  type ActiveWorkspaceSelection,
  getLastWorkspaceSelection,
  navigateToLastWorkspace,
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { triggerWorkspaceSwitcherCycle } from "@/workspace-switcher";
import { type AppShell, createAppShellRuns, returnFromSettings } from "./app-shell-runs";
import { useCoreActionRuns } from "./provider";
import { getWorkspaceSwitcherReleaseModifier } from "./workspace-keys";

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
  const pathname = usePathname();
  const router = useRouter();
  const openProjectPicker = useOpenAddProject();
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  // The workspace the last jump went to, ahead of the route catching up, so
  // repeated next/previous presses step from it.
  const jumpedWorkspaceRef = useRef<ActiveWorkspaceSelection | null>(null);

  useEffect(() => {
    if (activeWorkspaceSelection) {
      jumpedWorkspaceRef.current = activeWorkspaceSelection;
    }
  }, [activeWorkspaceSelection]);

  const shell: AppShell = {
    pathname: () => pathname,
    isMobile: () => isMobile,
    router: {
      push: (route) => router.push(route as Parameters<typeof router.push>[0]),
      replace: (route) => router.replace(route as Parameters<typeof router.replace>[0]),
      back: () => router.back(),
    },
    selectedWorkspace: () => jumpedWorkspaceRef.current ?? activeWorkspaceSelection,
    navigateToWorkspace: (target) => {
      jumpedWorkspaceRef.current = target;
      navigateToWorkspace(target);
    },
    navigateToLastWorkspace,
    cycleWorkspaceSwitcher: (delta) => {
      const currentWorkspace = activeWorkspaceSelection
        ? (getLastWorkspaceSelection() ?? activeWorkspaceSelection)
        : null;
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

  // Escape on desktop Settings goes back to the workspace. The workspace's
  // composer stays mounted and active under Settings, so Settings activates
  // the innermost scope while it shows.
  const isDesktopSettings = pathname.startsWith("/settings") && !isMobile;
  const settingsScope = useActionScope("paseo/settings", { active: isDesktopSettings });
  useActionHandler("paseo/agent.interrupt", () => returnFromSettings(shell), {
    scope: settingsScope,
  });
}
