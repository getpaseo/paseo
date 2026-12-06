import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";

const BACKGROUND_COMMAND_MS = 20_000;

function workspaceRow(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

async function rowHeight(page: Page, workspaceId: string): Promise<number> {
  const box = await workspaceRow(page, workspaceId).boundingBox();
  if (!box) throw new Error("workspace row is not laid out");
  return box.height;
}

async function seedBackgroundShellAgent(title: string): Promise<MockAgentWorkspace> {
  return await seedMockAgentWorkspace({
    repoPrefix: "waiting-status-",
    title,
    initialPrompt: `Please start a background shell command for ${BACKGROUND_COMMAND_MS}ms.`,
  });
}

test.describe("Waiting on background work", () => {
  test.describe.configure({ timeout: 120_000 });

  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("the agent's tab shows waiting, not running, once its turn has ended", async ({ page }) => {
    const subject = await seedBackgroundShellAgent("Tab subject");
    seeded.push(subject);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });

    await expect(page.getByLabel("Agent waiting").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel("Agent running")).toHaveCount(0);
  });

  test("the row shows the waiting mark at a steady height, then the unread dot when the command ends", async ({
    page,
  }) => {
    const subject = await seedBackgroundShellAgent("Row subject");
    const other = await seedMockAgentWorkspace({
      repoPrefix: "waiting-status-other-",
      title: "Other agent",
      initialPrompt: "Finish this turn.",
    });
    seeded.push(subject, other);
    await other.client.waitForFinish(other.agentId, 20_000);
    await other.client.clearWorkspaceAttention(other.workspaceId);

    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });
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
});
