import { expect, test } from "../support/fixtures";
import { selectWorkspaceAgentTab } from "../support/helpers/archive-tab";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { openWorkspaceContextMenu } from "../support/helpers/sidebar";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

async function startConversation(workspace: SeededWorkspace, title: string): Promise<string> {
  const agent = await workspace.client.createAgent({
    provider: "claude",
    model: "haiku",
    cwd: workspace.workspaceDirectory,
    workspaceId: workspace.workspaceId,
    title,
    initialPrompt: "Reply with the single word READY.",
  });
  await workspace.client.waitForFinish(agent.id, 180_000);
  return agent.id;
}

async function workspaceOf(workspace: SeededWorkspace, agentId: string) {
  const { entries } = await workspace.client.fetchAgents();
  return entries.find((entry) => entry.agent.id === agentId)?.agent.workspaceId;
}

test("the sidebar moves the open conversation and leaves the others", async ({ page }) => {
  test.setTimeout(420_000);
  const source = await seedWorkspace({ repoPrefix: "move-source-", git: false });
  const destination = await seedWorkspace({ repoPrefix: "move-destination-", git: false });
  try {
    const open = await startConversation(source, "Dashboard plan");
    const other = await startConversation(source, "Release notes");

    await page.goto(buildHostWorkspaceRoute(getServerId(), source.workspaceId));
    await selectWorkspaceAgentTab(page, open);
    await openWorkspaceContextMenu(page, source.workspaceId);
    await page
      .getByTestId(`sidebar-workspace-menu-move-agent-${getServerId()}:${source.workspaceId}`)
      .click();
    await expect(page.getByTestId("move-agent-sheet")).toContainText("Dashboard plan");
    await page.getByTestId(`move-agent-destination-${destination.workspaceId}`).click();
    await page.getByTestId("move-agent-confirm").click();

    await expect(page.getByTestId("move-agent-sheet")).toBeHidden({ timeout: 120_000 });
    await expect(page).toHaveURL(new RegExp(destination.workspaceId));
    await expect.poll(() => workspaceOf(source, open)).toBe(destination.workspaceId);
    expect(await workspaceOf(source, other)).toBe(source.workspaceId);
  } finally {
    await source.cleanup();
    await destination.cleanup();
  }
});
