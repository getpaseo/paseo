import type { ProjectSummary } from "@/utils/projects";
import type { CommandCenterContribution } from "./contributions";
import { joinSubtitleParts } from "./results";

export function projectSearchContributions(
  projects: readonly ProjectSummary[],
  sectionTitle: string,
  reveal: (project: ProjectSummary) => void,
  serverId?: string,
): CommandCenterContribution[] {
  return projects.flatMap((project, rank) =>
    project.hosts
      .filter((host) => !serverId || host.serverId === serverId)
      .map((host) => {
        const key =
          project.hosts.length === 1
            ? project.viewKey
            : JSON.stringify([project.viewKey, host.serverId]);
        return {
          id: `project:${key}`,
          group: "projects",
          groupRank: 0,
          rank,
          visibility: "query",
          keywords: [],
          presentation: {
            kind: "action",
            sectionTitle,
            title: host.projectName,
            subtitle: joinSubtitleParts([host.serverName, host.repoRoot]),
            testId: `command-center-project-${key}`,
          },
          run: () => reveal({ ...project, hosts: [host] }),
        };
      }),
  );
}
