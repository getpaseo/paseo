import type { ProjectIconProps } from "@getpaseo/plugin/client/ui";
import { useMemo, type ReactElement } from "react";
import { useShallow } from "zustand/shallow";
import { ProjectIconView } from "@/components/project-icon-view";
import { queryClient } from "@/data/query-client";
import { createProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { createProjectViewKey } from "@/projects/workspace-structure";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { FONT_WEIGHT } from "@/styles/theme";
import {
  projectDisplayNameFromProjectId,
  projectIconPlaceholderLabelFromDisplayName,
} from "@/utils/project-display-name";

const DEFAULT_SIZE = 16;

/** Host-rendered project icon reusing Paseo's icon cache, shared query client, and fallback box. */
export function ProjectIcon({
  project,
  size = DEFAULT_SIZE,
  displayName,
  testID,
}: ProjectIconProps): ReactElement {
  const hostId = project?.hostId ?? "";
  const projectId = project?.id ?? "";
  const resolvedSize =
    typeof size === "number" && Number.isFinite(size) && size > 0 ? size : DEFAULT_SIZE;

  const projectInfo = useSessionStore(
    useShallow((state) => {
      if (!hostId || !projectId) return null;
      const session = state.sessions[hostId];
      if (!session) return null;
      const entry = session.projects.get(projectId);
      if (entry) {
        return {
          name: entry.projectCustomName ?? entry.projectDisplayName,
          rootPath: entry.projectRootPath,
          projectKey: entry.projectKey ?? null,
          customIconRevision: entry.projectCustomIconRevision ?? null,
          iconRevision: entry.projectIconRevision,
        };
      }
      for (const workspace of session.workspaces.values()) {
        if (workspace.projectId === projectId) {
          return {
            name: workspace.projectDisplayName,
            rootPath: workspace.projectRootPath,
            projectKey: workspace.project?.projectKey ?? null,
            customIconRevision: workspace.projectCustomIconRevision ?? null,
            iconRevision: undefined,
          };
        }
      }
      return null;
    }),
  );

  // Subscribe to host runtime connection & client readiness so `useProjectIcons` enables fetches once online.
  useHostRuntimeIsConnected(hostId);
  useHostRuntimeClient(hostId);

  const projectViewKey = useMemo(
    () =>
      projectInfo?.projectKey
        ? createProjectViewKey({ kind: "equivalence", projectKey: projectInfo.projectKey })
        : createProjectViewKey({ kind: "placement", serverId: hostId, projectId }),
    [hostId, projectId, projectInfo?.projectKey],
  );

  const targets = useMemo(() => {
    if (!projectInfo) return [];
    const target = createProjectIconTarget({
      projectViewKey,
      placement: {
        serverId: hostId,
        projectId,
        iconWorkingDir: projectInfo.rootPath,
        customIconRevision: projectInfo.customIconRevision,
        iconRevision: projectInfo.iconRevision,
      },
    });
    return target ? [target] : [];
  }, [hostId, projectId, projectInfo, projectViewKey]);

  const iconByProjectViewKey = useProjectIcons({ projects: targets, queryClient });
  const iconDataUri = iconByProjectViewKey.get(projectViewKey) ?? null;

  const resolvedName =
    displayName?.trim() || projectInfo?.name || projectDisplayNameFromProjectId(projectId);
  const initial =
    projectIconPlaceholderLabelFromDisplayName(resolvedName).charAt(0).toUpperCase() || "?";
  const textStyle = useMemo(
    () => ({
      fontSize: Math.max(9, Math.round(resolvedSize * 0.5)),
      fontWeight: FONT_WEIGHT.semibold,
    }),
    [resolvedSize],
  );

  return (
    <ProjectIconView
      iconDataUri={iconDataUri}
      initial={initial}
      projectViewKey={projectViewKey}
      size={resolvedSize}
      textStyle={textStyle}
      testID={testID}
    />
  );
}
