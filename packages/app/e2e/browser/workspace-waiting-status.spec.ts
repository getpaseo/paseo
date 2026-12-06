import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { seedParentWithSubagent, seedSubagent } from "../support/helpers/subagents";
import { seedWorkspace } from "../support/helpers/seed-client";

const BACKGROUND_COMMAND_MS = 20_000;

function workspaceRow(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

async function rowHeight(page: Page, workspaceId: string): Promise<number> {
  const box = await workspaceRow(page, workspaceId).boundingBox();
  if (!box) throw new Error("workspace row is not laid out");
  return box.height;
}

async function seedBackgroundShellAgent(
  title: string,
  commandMs = BACKGROUND_COMMAND_MS,
): Promise<MockAgentWorkspace> {
  return await seedMockAgentWorkspace({
    repoPrefix: "waiting-status-",
    title,
    initialPrompt: `Please start a background shell command for ${commandMs}ms.`,
  });
}

test.describe("Waiting on background work", () => {
  test.describe.configure({ timeout: 120_000 });

  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("the agent's tab shows waiting, not running, once its turn has ended", async ({ page }) => {
    // The app opens after the agent exists, so the command must outlast a slow startup.
    const subject = await seedBackgroundShellAgent("Tab subject", 90_000);
    seeded.push(subject);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });

    await expect(page.getByLabel("Agent waiting").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel("Agent running")).toHaveCount(0);
    const pill = page.getByTestId("background-work");
    await expect(pill.getByTestId("status-waiting-ring")).toBeVisible();
    await expect(pill.getByTestId("status-ring")).toHaveCount(0);
  });

  test("the row shows the waiting mark at a steady height, then the unread dot when the command ends", async ({
    page,
  }) => {
    const other = await seedMockAgentWorkspace({
      repoPrefix: "waiting-status-other-",
      title: "Other agent",
      initialPrompt: "Finish this turn.",
    });
    seeded.push(other);
    await other.client.waitForFinish(other.agentId, 20_000);
    await other.client.clearWorkspaceAttention(other.workspaceId);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });

    // The command's timer starts when the agent is seeded, so seed it once the app is open.
    const subject = await seedBackgroundShellAgent("Row subject");
    seeded.push(subject);
    const row = workspaceRow(page, subject.workspaceId);

    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
      timeout: 30_000,
    });
    const waitingHeight = await rowHeight(page, subject.workspaceId);

    await expect(row.getByTestId("workspace-status-indicator-attention")).toBeVisible({
      timeout: BACKGROUND_COMMAND_MS + 15_000,
    });
    expect(await rowHeight(page, subject.workspaceId)).toBe(waitingHeight);
  });

  test("status grouping files the row under Waiting, then under Ready to review", async ({
    page,
  }) => {
    const other = await seedMockAgentWorkspace({
      repoPrefix: "waiting-status-other-",
      title: "Other agent",
      initialPrompt: "Finish this turn.",
    });
    seeded.push(other);
    await other.client.waitForFinish(other.agentId, 20_000);
    await other.client.clearWorkspaceAttention(other.workspaceId);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });
    await selectSidebarStatusGrouping(page);

    const subject = await seedBackgroundShellAgent("Grouped subject");
    seeded.push(subject);
    const rowTestId = `sidebar-workspace-row-${getServerId()}:${subject.workspaceId}`;
    const group = (bucket: string) => page.getByTestId(`sidebar-status-group-rows-${bucket}`);

    await expect(group("waiting").getByTestId(rowTestId)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("sidebar-status-group-waiting")).toContainText("Waiting");
    await expect(group("running").getByTestId(rowTestId)).toHaveCount(0);

    await expect(group("attention").getByTestId(rowTestId)).toBeVisible({
      timeout: BACKGROUND_COMMAND_MS + 15_000,
    });
    await expect(group("waiting").getByTestId(rowTestId)).toHaveCount(0);
  });

  test("the subagent pill counts a child that only waits on background work as waiting", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "waiting-status-pill-" });
    try {
      const agents = await seedParentWithSubagent(workspace, {
        parentTitle: "Pill parent",
        childTitle: "Working child",
      });
      const waitingChild = await seedSubagent(workspace, {
        parentId: agents.parent.id,
        title: "Waiting child",
      });
      await workspace.client.sendAgentMessage(
        agents.child.id,
        "Please hold a running shell tool call for 90000ms.",
      );
      await workspace.client.sendAgentMessage(
        waitingChild.id,
        "Please start a background shell command for 90000ms.",
      );
      await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });

      const pill = page.getByTestId("subagents-track-header");
      await expect(pill).toContainText("1 working", { timeout: 30_000 });
      await expect(pill).toContainText("1 waiting");
      await expect(pill.getByTestId("status-waiting-ring")).toHaveCount(1);
    } finally {
      await workspace.cleanup();
    }
  });
});
