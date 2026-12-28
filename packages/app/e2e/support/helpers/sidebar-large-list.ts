import { expect, type Locator, type Page } from "@playwright/test";
import { projectEquivalenceViewKey } from "./project-view-key";
import { connectSeedClient, type SeedDaemonClient } from "./seed-client";
import { workspaceRowTestId } from "./sidebar";
import { createTempDirectory } from "./workspace";

export interface LargeListProject {
  projectKey: string;
  name: string;
  workspaceId: string;
}

export interface LargeSidebarList {
  /** In creation order, which is the order an untouched sidebar lists them in. */
  projects: LargeListProject[];
  cleanup: () => Promise<void>;
}

/** Projects of one workspace each, enough of them to run many screens past the sidebar's end. */
export async function seedLargeSidebarList(projectCount: number): Promise<LargeSidebarList> {
  const client: SeedDaemonClient = await connectSeedClient();
  const directories: Awaited<ReturnType<typeof createTempDirectory>>[] = [];
  const projectIds: string[] = [];
  const cleanup = async () => {
    for (const projectId of projectIds) await client.removeProject(projectId);
    await client.close();
    for (const directory of directories) await directory.cleanup();
  };
  try {
    const seeded: { projectId: string; name: string; workspaceId: string }[] = [];
    for (let index = 0; index < projectCount; index += 1) {
      const directory = await createTempDirectory(`sidebar-large-${index}-`);
      directories.push(directory);
      const { workspace, error } = await client.createWorkspace({
        source: { kind: "directory", path: directory.path },
        title: `Large list workspace ${index}`,
      });
      if (!workspace) throw new Error(error ?? "Workspace creation failed");
      projectIds.push(workspace.projectId);
      seeded.push({
        projectId: workspace.projectId,
        name: workspace.projectDisplayName,
        workspaceId: workspace.id,
      });
    }
    const listed = await client.listProjects();
    const keys = new Map(listed.projects.map((item) => [item.projectId, item.projectKey]));
    const projects = seeded.map(({ projectId, name, workspaceId }) => {
      const projectKey = keys.get(projectId);
      if (!projectKey) throw new Error(`Project ${projectId} was not listed`);
      return { projectKey, name, workspaceId };
    });
    return { projects, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function largeListProjectRow(page: Page, project: LargeListProject): Locator {
  return page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(project.projectKey)}`);
}

export function largeListWorkspaceRow(page: Page, project: LargeListProject): Locator {
  return page.getByTestId(workspaceRowTestId(project.workspaceId));
}

export async function expectInSidebar(page: Page, project: LargeListProject): Promise<void> {
  await expect(largeListProjectRow(page, project)).toBeInViewport();
  await expect(largeListWorkspaceRow(page, project)).toBeVisible();
}

export async function expectNotMounted(page: Page, project: LargeListProject): Promise<void> {
  await expect(largeListProjectRow(page, project)).toHaveCount(0);
  await expect(largeListWorkspaceRow(page, project)).toHaveCount(0);
}
