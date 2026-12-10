import { useMemo, useSyncExternalStore } from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import type { HostBadgeModel } from "@/hosts/appearance";
import { shouldShowSidebarHostLabels } from "@/hooks/use-sidebar-workspaces-list";
import { useHostBadges } from "@/hosts/use-host-badges";
import { createProjectIconTarget, type ProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStructure } from "@/stores/session-store-hooks";
import { workspaceEqualityFns } from "@/stores/session-store-hooks/selectors";
import { workspaceMruStore } from "@/workspace-switcher/mru";
import {
  selectRecentProjectCombos,
  type RecentProjectCombo,
  type RecentProjectWorkspaceRecord,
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
  const { projects } = useWorkspaceStructure(serverIds);
  const supportsWorkspaceMultiplicityByServerId = useHostFeatureMap(
    serverIds,
    "workspaceMultiplicity",
  );
  const mru = useSyncExternalStore(subscribeMru, getMruOrder, getMruOrder);

  const selectWorkspaces = useMemo(
    () =>
      (state: {
        sessions: Record<
          string,
          | {
              workspaces: Map<
                string,
                {
                  id: string;
                  projectId: string;
                  lastUserMessageAt: Date | null;
                  createdAt: Date | null;
                  background?: boolean;
                  archivingAt: string | null;
                }
              >;
            }
          | undefined
        >;
      }): RecentProjectWorkspaceRecord[] => {
        const records: RecentProjectWorkspaceRecord[] = [];
        for (const serverId of serverIds) {
          const workspaces = state.sessions[serverId]?.workspaces;
          if (!workspaces) continue;
          for (const workspace of workspaces.values()) {
            const activityDate = workspace.lastUserMessageAt ?? workspace.createdAt;
            records.push({
              serverId,
              workspaceId: workspace.id,
              projectId: workspace.projectId,
              activityAtMs: activityDate?.getTime() ?? 0,
              background: workspace.background,
              archivingAt: workspace.archivingAt,
            });
          }
        }
        return records;
      },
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

  const showHostBadges = useMemo(() => shouldShowSidebarHostLabels(projects), [projects]);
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
