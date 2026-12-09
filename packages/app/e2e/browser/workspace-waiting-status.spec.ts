import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import { seedLeadAwaitingWorkers } from "../support/helpers/awaiting-agents";
import {
  closeSidebarDisplayPreferences,
  openSidebarDisplayPage,
  selectSidebarStatusGrouping,
} from "../support/helpers/sidebar";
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

function waitingCount(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-waiting-count-${getServerId()}:${workspaceId}`);
}

async function toggleWaitingCount(page: Page): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-show");
  await page.getByRole("menuitem", { name: "Waiting count", exact: true }).click();
  await closeSidebarDisplayPreferences(page);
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

  test("the row counts the background work, never changes height, and follows the Waiting count toggle", async ({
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

    const subject = await seedBackgroundShellAgent("Counted subject", 90_000);
    seeded.push(subject);
    const row = workspaceRow(page, subject.workspaceId);
    const count = waitingCount(page, subject.workspaceId);

    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
      timeout: 30_000,
    });
    await expect(count).toHaveText("1");
    await expect(count.getByTestId("status-waiting-ring")).toBeVisible();
    const withCount = await rowHeight(page, subject.workspaceId);

    await toggleWaitingCount(page);
    await expect(count).toHaveCount(0);
    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible();
    expect(await rowHeight(page, subject.workspaceId)).toBe(withCount);

    await toggleWaitingCount(page);
    await expect(count).toHaveText("1");
  });

  test("a lead waiting on agents in other workspaces shows waiting and a count that drops as each reports", async ({
    page,
  }) => {
    const fleet = await seedLeadAwaitingWorkers(3);
    try {
      await openAgentRoute(page, {
        workspaceId: fleet.lead.workspaceId,
        agentId: fleet.lead.agentId,
      });
      const row = workspaceRow(page, fleet.lead.workspaceId);
      const count = waitingCount(page, fleet.lead.workspaceId);

      await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
        timeout: 30_000,
      });
      await expect(count).toHaveText("3");

      await fleet.workers[0]?.finish();
      await expect(count).toHaveText("2", { timeout: 30_000 });
      await fleet.workers[1]?.finish();
      await expect(count).toHaveText("1", { timeout: 30_000 });
      await fleet.workers[2]?.finish();
      await expect(count).toHaveCount(0, { timeout: 30_000 });
      await expect(row.getByTestId("workspace-status-indicator-waiting")).toHaveCount(0);
    } finally {
      await fleet.cleanup();
    }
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

async function readWaitingOn(
  client: MockAgentWorkspace["client"],
  agentId: string,
): Promise<number> {
  const result = await client.fetchAgent({ agentId });
  const waitingOn = (result?.agent as { waitingOn?: number } | undefined)?.waitingOn;
  return typeof waitingOn === "number" ? waitingOn : 0;
}

test.describe("Waiting on provider subagents", () => {
  test.describe.configure({ timeout: 120_000 });
  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("the agent's tab shows waiting, not the finished dot, while a provider subagent runs", async ({
    page,
  }) => {
    const subject = await seedMockAgentWorkspace({
      repoPrefix: "provider-waiting-tab-",
      title: "Provider child parent",
      initialPrompt: "Please start a provider subagent for 90000ms.",
    });
    seeded.push(subject);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    const tab = page.getByTestId(`workspace-tab-agent_${subject.agentId}`).first();
    await expect(tab.getByLabel("Agent waiting")).toBeVisible({ timeout: 30_000 });
  });

  test("the tab leaves the waiting mark and the row shows the unread dot once the provider subagent ends", async ({
    page,
  }) => {
    const other = await seedMockAgentWorkspace({
      repoPrefix: "provider-waiting-other-",
      title: "Other agent",
      initialPrompt: "Finish this turn.",
    });
    seeded.push(other);
    await other.client.waitForFinish(other.agentId, 20_000);
    await other.client.clearWorkspaceAttention(other.workspaceId);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });

    // Stay here. The subject's turn ends as soon as the provider subagent
    // starts, and that finish marks the workspace unread. Opening the subject
    // clears the unread, and the subagent's own end does not mark it again.
    // The row is not a clock: while the subagent runs the workspace bucket is
    // running, which outranks waiting, so the waiting mark never shows.
    // waitingOn on the daemon client does count that subagent.
    const subject = await seedMockAgentWorkspace({
      repoPrefix: "provider-waiting-end-",
      title: "Provider child parent",
      initialPrompt: `Please start a provider subagent for ${BACKGROUND_COMMAND_MS}ms.`,
    });
    seeded.push(subject);
    await expect
      .poll(async () => readWaitingOn(subject.client, subject.agentId), {
        timeout: 30_000,
        intervals: [250],
        message:
          "a running provider subagent must raise waitingOn; 0 means the row is the finished unread dot",
      })
      .toBeGreaterThan(0);
    await expect
      .poll(async () => readWaitingOn(subject.client, subject.agentId), {
        timeout: BACKGROUND_COMMAND_MS + 15_000,
        intervals: [250],
        message: "waitingOn must return to 0 once the provider subagent ends",
      })
      .toBe(0);

    const row = workspaceRow(page, subject.workspaceId);
    await expect(row.getByTestId("workspace-status-indicator-attention")).toBeVisible({
      timeout: 15_000,
    });
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    const tab = page.getByTestId(`workspace-tab-agent_${subject.agentId}`).first();
    await expect(tab.getByLabel("Agent waiting")).toHaveCount(0);
  });
});
