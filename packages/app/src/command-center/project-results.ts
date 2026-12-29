import type { ProjectSummary } from "@/utils/projects";
import type { CommandCenterContribution } from "./contributions";
import { joinSubtitleParts } from "./results";

export function projectSearchContributions(
  projects: readonly ProjectSummary[],
  sectionTitle: string,
  reveal: (project: Pick<ProjectSummary, "hosts">) => void,
  serverId?: string,
): CommandCenterContribution[] {
  return projects.flatMap((project, rank) => {
    const hosts = serverId
      ? project.hosts.filter((host) => host.serverId === serverId)
      : project.hosts;
    const [first] = hosts;
    if (!first) return [];
    const grouped = hosts.length > 1;
    return [
      {
        id: `project:${project.viewKey}`,
        group: "projects",
        groupRank: 0,
        rank,
        visibility: "query",
        keywords: grouped ? hosts.flatMap((host) => [host.projectName, host.repoRoot]) : [],
        presentation: {
          kind: "action",
          sectionTitle,
          title: grouped ? project.projectName : first.projectName,
          subtitle: grouped
            ? joinSubtitleParts(hosts.map((host) => host.serverName))
            : joinSubtitleParts([first.serverName, first.repoRoot]),
          testId: `command-center-project-${project.viewKey}`,
        },
        run: () => reveal({ hosts }),
      },
    ];
  });
}
