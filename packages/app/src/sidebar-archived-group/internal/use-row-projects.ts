import { useMemo } from "react";
import type { ArchivedWorkspace } from "@/archived-workspaces";
import { useProjects } from "@/hooks/use-projects";
import { createProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { getProjectSummaryForHostProject } from "@/utils/projects";

export interface RowProject {
  viewKey: string;
  name: string;
  iconDataUri: string | null;
}

const NO_ROWS: readonly ArchivedWorkspace[] = [];

/** The project each archived row belongs to, with the icon the live list shows for it. */
export function useRowProjects(
  rows: readonly ArchivedWorkspace[] = NO_ROWS,
): ReadonlyMap<string, RowProject> {
  const { projects } = useProjects({ enabled: rows.length > 0 });
  const summaries = useMemo(
    () =>
      rows.map((workspace) => ({
        workspace,
        project: workspace.projectKey
          ? getProjectSummaryForHostProject(projects, workspace.serverId, workspace.projectKey)
          : undefined,
      })),
    [projects, rows],
  );
  const iconTargets = useMemo(
    () =>
      summaries.flatMap(({ workspace, project }) => {
        const host = project?.hosts.find((entry) => entry.serverId === workspace.serverId);
        if (!project || !host) return [];
        const target = createProjectIconTarget({
          projectViewKey: project.viewKey,
          placement: { ...host, iconWorkingDir: host.repoRoot },
        });
        return target ? [target] : [];
      }),
    [summaries],
  );
  const icons = useProjectIcons({ projects: iconTargets });
  return useMemo(
    () =>
      new Map(
        summaries.map(({ workspace, project }) => [
          workspace.key,
          {
            viewKey: project?.viewKey ?? `archived:${workspace.key}`,
            name: project?.projectName ?? workspace.projectName ?? workspace.name,
            iconDataUri: project ? (icons.get(project.viewKey) ?? null) : null,
          },
        ]),
      ),
    [icons, summaries],
  );
}
