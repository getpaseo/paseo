import { useRouter } from "expo-router";
import { useActionHandler, useActionRegistry } from "@/actions";
import { getDisplayPlatform, useKeybindings } from "@/keyboard";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { useSettingsCoversWorkspace } from "@/navigation/settings-presentation/covers-workspace";
import {
  navigateToLastWorkspace,
  navigateToWorkspace,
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
  const getRouteLocation = useGetCurrentRouteLocation();
  const router = useRouter();
  const openProjectPicker = useOpenAddProject();

  const shell: AppShell = {
    pathname: () => getRouteLocation().pathname,
    isMobile: () => isMobile,
    router: {
      push: (route) => router.push(route as Parameters<typeof router.push>[0]),
      replace: (route) => router.replace(route as Parameters<typeof router.replace>[0]),
      back: () => router.back(),
    },
    selectedWorkspace: () => getRouteLocation().activeWorkspace,
    navigateToWorkspace: (target) => {
      navigateToWorkspace(target);
    },
    navigateToLastWorkspace,
    cycleWorkspaceSwitcher: (delta) => {
      const currentWorkspace = getRouteLocation().activeWorkspace;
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
  useActionHandler("paseo/agent.interrupt", () => returnFromSettings(shell), {
    enabled: settingsCoversWorkspace,
  });
}
