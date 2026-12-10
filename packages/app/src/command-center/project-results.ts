import type { ProjectSummary } from "@/utils/projects";
import type { CommandCenterContribution } from "./contributions";
import { joinSubtitleParts } from "./results";

export function projectSearchContributions(
  projects: readonly ProjectSummary[],
  sectionTitle: string,
  reveal: (project: ProjectSummary) => void,
): CommandCenterContribution[] {
  return projects.map((project, rank) => ({
    id: `project:${project.viewKey}`,
    group: "projects",
    groupRank: 0,
    rank,
    visibility: "query",
    keywords: [],
    presentation: {
      kind: "action",
      sectionTitle,
      title: project.projectName,
      subtitle: project.hosts
        .map((host) => joinSubtitleParts([host.serverName, host.repoRoot]))
        .join(" · "),
      testId: `command-center-project-${project.viewKey}`,
    },
    run: () => reveal(project),
  }));
}
