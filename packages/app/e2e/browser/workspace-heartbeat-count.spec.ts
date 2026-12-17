import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import {
  addHeartbeat,
  deleteHeartbeat,
  pauseHeartbeat,
  resumeHeartbeat,
  workspaceHeartbeatCount,
} from "../support/helpers/heartbeats";
import {
  closeSidebarDisplayPreferences,
  openSidebarDisplayPage,
  selectSidebarStatusGrouping,
} from "../support/helpers/sidebar";

function rowTestId(workspaceId: string): string {
  return `sidebar-workspace-row-${getServerId()}:${workspaceId}`;
}

function workspaceRow(page: Page, workspaceId: string) {
  return page.getByTestId(rowTestId(workspaceId));
}

function rowInStatusGroup(page: Page, bucket: string, workspaceId: string) {
  return page
    .getByTestId(`sidebar-status-group-rows-${bucket}`)
    .getByTestId(rowTestId(workspaceId));
}

function waitingCount(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-waiting-count-${getServerId()}:${workspaceId}`);
}

async function rowHeight(page: Page, workspaceId: string): Promise<number> {
  const box = await workspaceRow(page, workspaceId).boundingBox();
  if (!box) throw new Error("workspace row is not laid out");
  return box.height;
}

async function toggleHeartbeats(page: Page): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-show");
  await page.getByRole("menuitem", { name: "Heartbeats", exact: true }).click();
  await closeSidebarDisplayPreferences(page);
}

async function seedFinishedAgent(title: string): Promise<MockAgentWorkspace> {
  const subject = await seedMockAgentWorkspace({
    repoPrefix: "heartbeat-count-",
    title,
    initialPrompt: "Finish this turn.",
  });
  await subject.client.waitForFinish(subject.agentId, 20_000);
  await subject.client.clearWorkspaceAttention(subject.workspaceId);
  return subject;
}

test.describe("Heartbeats on the workspace row", () => {
  test.describe.configure({ timeout: 120_000 });

  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("a done row counts its heartbeats as they change, and stays done at a steady height", async ({
    page,
  }) => {
    const subject = await seedFinishedAgent("Heartbeat subject");
    seeded.push(subject);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    await selectSidebarStatusGrouping(page);

    const row = workspaceRow(page, subject.workspaceId);
    const count = workspaceHeartbeatCount(page, subject.workspaceId);
    await expect(rowInStatusGroup(page, "done", subject.workspaceId)).toBeVisible();
    await expect(count).toHaveCount(0);
    const plainHeight = await rowHeight(page, subject.workspaceId);

    const first = await addHeartbeat(subject, "Check CI");
    await expect(count).toHaveText("1");
    await expect(count).toHaveAccessibleName("1 heartbeat");
    const second = await addHeartbeat(subject, "Check reviews");
    await expect(count).toHaveText("2");
    await expect(count).toHaveAccessibleName("2 heartbeats");

    await expect(rowInStatusGroup(page, "done", subject.workspaceId)).toBeVisible();
    await expect(row.getByTestId("workspace-status-indicator-waiting")).toHaveCount(0);
    await expect(waitingCount(page, subject.workspaceId)).toHaveCount(0);
    expect(await rowHeight(page, subject.workspaceId)).toBe(plainHeight);

    await pauseHeartbeat(subject, first);
    await expect(count).toHaveText("1");
    await resumeHeartbeat(subject, first);
    await expect(count).toHaveText("2");
    await deleteHeartbeat(subject, first);
    await deleteHeartbeat(subject, second);
    await expect(count).toHaveCount(0);
    expect(await rowHeight(page, subject.workspaceId)).toBe(plainHeight);
  });

  test("the Heartbeats item in the Show menu hides and shows the count", async ({ page }) => {
    const subject = await seedFinishedAgent("Toggle subject");
    seeded.push(subject);
    await addHeartbeat(subject, "Check CI");
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });

    const count = workspaceHeartbeatCount(page, subject.workspaceId);
    await expect(count).toHaveText("1", { timeout: 30_000 });
    const withCount = await rowHeight(page, subject.workspaceId);

    await toggleHeartbeats(page);
    await expect(count).toHaveCount(0);
    expect(await rowHeight(page, subject.workspaceId)).toBe(withCount);

    await toggleHeartbeats(page);
    await expect(count).toHaveText("1");
  });

  test("a heartbeat sits beside the waiting count without adding to it", async ({ page }) => {
    const other = await seedFinishedAgent("Other agent");
    seeded.push(other);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });

    // The command's timer starts when the agent is seeded, so seed it once the app is open.
    const subject = await seedMockAgentWorkspace({
      repoPrefix: "heartbeat-waiting-",
      title: "Waiting subject",
      initialPrompt: "Please start a background shell command for 90000ms.",
    });
    seeded.push(subject);
    await addHeartbeat(subject, "Check CI");

    const row = workspaceRow(page, subject.workspaceId);
    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
      timeout: 30_000,
    });
    await expect(waitingCount(page, subject.workspaceId)).toHaveText("1");
    await expect(workspaceHeartbeatCount(page, subject.workspaceId)).toHaveText("1");
  });
});
