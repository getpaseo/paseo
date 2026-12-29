import { useOffscreenSubscription } from "@/mobile-panels/offscreen-workspace";
import { useMemo, useSyncExternalStore } from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useSidebarRowItems } from "@/components/sidebar/display-preferences/model";
import { shouldShowSidebarHostLabels } from "@/hooks/use-sidebar-workspaces-list";
import type { HostBadgeModel } from "@/hosts/appearance";
import { useHostBadges } from "@/hosts/use-host-badges";
import { createProjectIconTarget, type ProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useProjectVisibilityStore } from "@/stores/project-visibility-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStructure } from "@/stores/session-store-hooks";
import { workspaceEqualityFns } from "@/stores/session-store-hooks/selectors";
import { workspaceMruStore } from "@/workspace-switcher/mru";
import {
  createRecentProjectWorkspacesSelector,
  selectRecentProjectCombos,
  type RecentProjectCombo,
} from "./recent-project-combos";

export interface RecentProjectComboViewModel extends RecentProjectCombo {
  iconDataUri: string | null;
  hostBadge: HostBadgeModel | null;
}

function subscribeMru(listener: () => void): () => void {
  return workspaceMruStore.subscribe(listener);
}

function getMruOrder(): readonly ActiveWorkspaceSelection[] {
  return workspaceMruStore.getOrder();
}

export function useRecentProjectCombos(): readonly RecentProjectComboViewModel[] {
  const hosts = useHosts();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const hiddenProjectKeys = useProjectVisibilityStore((state) => state.hiddenProjectKeys);
  const { projects } = useWorkspaceStructure(serverIds, undefined, hiddenProjectKeys);
  const rowItems = useSidebarRowItems();
  const supportsWorkspaceMultiplicityByServerId = useHostFeatureMap(
    serverIds,
    "workspaceMultiplicity",
  );
  const subscribe = useOffscreenSubscription(subscribeMru);
  const mru = useSyncExternalStore(subscribe, getMruOrder, getMruOrder);

  const selectWorkspaces = useMemo(
    () => createRecentProjectWorkspacesSelector(serverIds),
    [serverIds],
  );

  const workspaces = useStoreWithEqualityFn(
    useSessionStore,
    selectWorkspaces,
    workspaceEqualityFns.deep,
  );

  const rawCombos = useMemo(
    () =>
      selectRecentProjectCombos({
        mru,
        projects,
        workspaces,
        hosts,
        supportsWorkspaceMultiplicityByServerId,
      }),
    [hosts, mru, projects, supportsWorkspaceMultiplicityByServerId, workspaces],
  );

  const showHostBadges = useMemo(
    // The pills offer projects only, so only the projects' hosts can tell two pills apart.
    () => rowItems.host && shouldShowSidebarHostLabels({ projects, unownedWorkspaces: [] }),
    [projects, rowItems.host],
  );
  const hostBadgeByServerId = useHostBadges({ enabled: showHostBadges });

  const iconTargets = useMemo<ProjectIconTarget[]>(() => {
    const targets: ProjectIconTarget[] = [];
    for (const combo of rawCombos) {
      const target = createProjectIconTarget({
        projectViewKey: combo.key,
        placement: {
          serverId: combo.serverId,
          projectId: combo.projectId,
          iconWorkingDir: combo.sourceDirectory,
          customIconRevision: combo.customIconRevision,
          iconRevision: combo.iconRevision,
        },
      });
      if (target) targets.push(target);
    }
    return targets;
  }, [rawCombos]);

  const iconDataByComboKey = useProjectIcons({ projects: iconTargets });

  return useMemo<RecentProjectComboViewModel[]>(
    () =>
      rawCombos.map((combo) => ({
        ...combo,
        iconDataUri: iconDataByComboKey.get(combo.key) ?? null,
        hostBadge: showHostBadges ? (hostBadgeByServerId.get(combo.serverId) ?? null) : null,
      })),
    [hostBadgeByServerId, iconDataByComboKey, rawCombos, showHostBadges],
  );
}
