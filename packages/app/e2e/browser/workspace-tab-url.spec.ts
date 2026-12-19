import type { Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { createMockIdleAgent, type ArchiveTabAgent } from "../support/helpers/archive-tab";
import { expectRootLayoutUnbroken, markRootLayoutNode } from "../support/helpers/delayed-history";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { leaveWorkspaceViaSchedules } from "../support/helpers/workspace-setup";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

function agentTab(page: Page, agentId: string) {
  return page.getByTestId(`workspace-tab-agent_${agentId}`).filter({ visible: true }).first();
}

function currentRoute(page: Page) {
  const url = new URL(page.url());
  return `${url.pathname}${url.search}`;
}

async function expectAgentInAddressBar(page: Page, workspaceId: string, agentId: string) {
  await expect
    .poll(() => currentRoute(page), { timeout: 30_000 })
    .toBe(`${buildHostWorkspaceRoute(getServerId(), workspaceId)}?agent=${agentId}`);
}

async function expectAgentFocused(page: Page, agentId: string) {
  await expect(agentTab(page, agentId)).toHaveAttribute("aria-selected", "true", {
    timeout: 30_000,
  });
}

async function openAgentLink(page: Page, workspaceId: string, agentId: string) {
  await page.goto(`${buildHostWorkspaceRoute(getServerId(), workspaceId)}?agent=${agentId}`);
  await waitForWorkspaceTabsVisible(page);
  await expectAgentFocused(page, agentId);
  await expectAgentInAddressBar(page, workspaceId, agentId);
}

async function seedWorkspaceWithAgents(prefix: string, titles: string[]) {
  const workspace = await seedWorkspace({ repoPrefix: prefix });
  const agents: ArchiveTabAgent[] = [];
  for (const title of titles) {
    agents.push(
      await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title,
      }),
    );
  }
  return { workspace, agents };
}

test.describe("Workspace tab URL", () => {
  test.describe.configure({ timeout: 180_000 });

  test("the address bar names the focused agent and its link reopens it", async ({ page }) => {
    const { workspace, agents } = await seedWorkspaceWithAgents("tab-url-", [
      "Tab URL first",
      "Tab URL second",
    ]);
    const [first, second] = agents;
    try {
      await test.step("a link focuses the agent it names", async () => {
        await openAgentLink(page, workspace.workspaceId, first.id);
        await openAgentLink(page, workspace.workspaceId, second.id);
      });

      await test.step("clicking a tab updates the address bar", async () => {
        await agentTab(page, first.id).click();
        await expectAgentFocused(page, first.id);
        await expectAgentInAddressBar(page, workspace.workspaceId, first.id);
      });

      await test.step("reload keeps the tab", async () => {
        await page.reload();
        await waitForWorkspaceTabsVisible(page);
        await expectAgentFocused(page, first.id);
        await expectAgentInAddressBar(page, workspace.workspaceId, first.id);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("Back and Forward across page loads restore the tab each URL named", async ({ page }) => {
    const { workspace, agents } = await seedWorkspaceWithAgents("tab-url-history-", [
      "History first",
      "History second",
    ]);
    const [first, second] = agents;
    try {
      await openAgentLink(page, workspace.workspaceId, second.id);
      await openAgentLink(page, workspace.workspaceId, first.id);

      // The saved layout last focused the first agent; the older URL still names the second.
      await page.goBack();
      await waitForWorkspaceTabsVisible(page);
      await expectAgentFocused(page, second.id);
      await expectAgentInAddressBar(page, workspace.workspaceId, second.id);

      await page.goForward();
      await waitForWorkspaceTabsVisible(page);
      await expectAgentFocused(page, first.id);
      await expectAgentInAddressBar(page, workspace.workspaceId, first.id);
    } finally {
      await workspace.cleanup();
    }
  });

  test("Back from Schedules returns to the agent without remounting it", async ({ page }) => {
    const { workspace, agents } = await seedWorkspaceWithAgents("tab-url-schedules-", [
      "Schedules first",
      "Schedules second",
    ]);
    const [first, second] = agents;
    try {
      await openAgentLink(page, workspace.workspaceId, second.id);
      await openAgentLink(page, workspace.workspaceId, first.id);
      await markRootLayoutNode(page);
      const composer = await page
        .getByTestId("message-input-root")
        .filter({ visible: true })
        .first()
        .elementHandle();
      expect(composer).not.toBeNull();

      await leaveWorkspaceViaSchedules(page);
      await page.goBack();

      await expectAgentFocused(page, first.id);
      await expectAgentInAddressBar(page, workspace.workspaceId, first.id);
      await expectRootLayoutUnbroken(page);
      expect(await composer!.evaluate((node) => node.isConnected)).toBe(true);
    } finally {
      await workspace.cleanup();
    }
  });
});
