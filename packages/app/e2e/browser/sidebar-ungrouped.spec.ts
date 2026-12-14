import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { seedMockAgentWorkspace, type MockAgentWorkspace } from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import {
  listOfferedSidebarSorts,
  pinWorkspaceFromSidebar,
  readSidebarSortValue,
  selectSidebarGrouping,
  selectSidebarSort,
} from "../support/helpers/sidebar";

const FINISH_MS = 20_000;

async function seedFinishedWorkspace(title: string): Promise<MockAgentWorkspace> {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "sidebar-ungrouped-",
    title,
    initialPrompt: "Finish this turn.",
  });
  await workspace.client.waitForFinish(workspace.agentId, FINISH_MS);
  return workspace;
}

async function waitForPendingQuestion(workspace: MockAgentWorkspace): Promise<void> {
  await expect
    .poll(
      async () => {
        const snapshot = await workspace.client.fetchAgent({ agentId: workspace.agentId });
        return snapshot?.agent.pendingPermissions.length ?? 0;
      },
      { timeout: FINISH_MS },
    )
    .toBeGreaterThan(0);
}

/** The workspace ids in the flat list, top to bottom. Pinned rows are not part of it. */
async function flatListOrder(page: Page): Promise<string[]> {
  const rows = page
    .getByTestId("sidebar-status-group-rows-all")
    .locator('[data-testid^="sidebar-workspace-row-"]');
  const testIds = await rows.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-testid") ?? ""),
  );
  const prefix = `sidebar-workspace-row-${getServerId()}:`;
  return testIds.map((testId) => testId.slice(prefix.length));
}

async function expectFlatListOrder(page: Page, workspaces: MockAgentWorkspace[]): Promise<void> {
  await expect
    .poll(() => flatListOrder(page), { timeout: 30_000 })
    .toEqual(workspaces.map((workspace) => workspace.workspaceId));
}

test.describe("Sidebar group: none", () => {
  test.describe.configure({ timeout: 180_000 });

  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("shows one flat list, sorts it, and gives Project and Status grouping back unchanged", async ({
    page,
  }) => {
    const first = await seedFinishedWorkspace("First");
    const second = await seedFinishedWorkspace("Second");
    const third = await seedFinishedWorkspace("Third");
    seeded.push(first, second, third);

    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
      timeout: 30_000,
    });
    // Project grouping keeps Manual, which only it offers.
    await selectSidebarSort(page, "manual");
    expect(await readSidebarSortValue(page)).toContain("Manual");

    // 1. Group: None is one list with no group headers; a pinned row stays in Pinned above it.
    await selectSidebarGrouping(page, "none");
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    await pinWorkspaceFromSidebar(page, third.workspaceId);
    await expect(
      page
        .getByTestId("sidebar-pinned-section")
        .getByTestId(`sidebar-workspace-row-${getServerId()}:${third.workspaceId}`),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid^="sidebar-status-group-attention"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(0);
    await expectFlatListOrder(page, [second, first]);

    // 2. The sorts under None, and Manual is not one of them: the stored Manual reads as Created.
    expect(await listOfferedSidebarSorts(page)).toEqual([
      "created",
      "lastPrompt",
      "status",
      "statusChange",
    ]);
    expect(await readSidebarSortValue(page)).toContain("Created");

    await first.client.sendAgentMessage(first.agentId, "Finish this turn again.");
    await first.client.waitForFinish(first.agentId, FINISH_MS);
    await selectSidebarSort(page, "lastPrompt");
    await expectFlatListOrder(page, [first, second]);

    // 3. Status change: a workspace whose status changes moves to the top.
    await selectSidebarSort(page, "statusChange");
    await second.client.clearWorkspaceAttention(second.workspaceId);
    await expectFlatListOrder(page, [second, first]);
    await first.client.clearWorkspaceAttention(first.workspaceId);
    await expectFlatListOrder(page, [first, second]);

    // 6. Reloading keeps the choice.
    await page.reload();
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    expect(await readSidebarSortValue(page)).toContain("Status change");
    await expectFlatListOrder(page, [first, second]);

    // 4. Project grouping reads a sort it does not offer as Created ...
    await selectSidebarGrouping(page, "project");
    await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
      timeout: 30_000,
    });
    expect(await listOfferedSidebarSorts(page)).toEqual(["manual", "created", "lastPrompt"]);
    expect(await readSidebarSortValue(page)).toContain("Created");

    // ... and Status grouping offers no sort at all.
    await selectSidebarGrouping(page, "status");
    await expect(page.getByTestId("sidebar-status-group-done")).toBeVisible({ timeout: 30_000 });
    expect(await readSidebarSortValue(page)).toBeNull();
  });

  test("Project grouping gets the stored Manual sort back after a visit to None", async ({
    page,
  }) => {
    const only = await seedFinishedWorkspace("Only");
    seeded.push(only);

    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
      timeout: 30_000,
    });
    await selectSidebarSort(page, "manual");

    await selectSidebarGrouping(page, "none");
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    await selectSidebarGrouping(page, "project");
    await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
      timeout: 30_000,
    });

    expect(await readSidebarSortValue(page)).toContain("Manual");
  });

  test("a row's waiting count shows under Group: None as it does in Status grouping", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
      timeout: 30_000,
    });
    // Seeded once the app is open so the command outlasts a slow startup.
    const waiting = await seedMockAgentWorkspace({
      repoPrefix: "sidebar-ungrouped-",
      title: "Waiting",
      initialPrompt: "Please start a background shell command for 120000ms.",
    });
    seeded.push(waiting);
    const count = page.getByTestId(
      `sidebar-workspace-waiting-count-${getServerId()}:${waiting.workspaceId}`,
    );

    await selectSidebarGrouping(page, "status");
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    await expect(count).toBeVisible({ timeout: 30_000 });

    await selectSidebarGrouping(page, "none");
    await expect(page.getByTestId("sidebar-status-group-rows-all")).toBeVisible({
      timeout: 30_000,
    });
    await expect(count).toBeVisible({ timeout: 30_000 });
  });

  test("sorts the flat list by status order, updates live, and persists across reload", async ({
    page,
  }) => {
    const doneOlder = await seedFinishedWorkspace("Done older");
    await doneOlder.client.clearWorkspaceAttention(doneOlder.workspaceId);
    const doneNewer = await seedFinishedWorkspace("Done newer");
    await doneNewer.client.clearWorkspaceAttention(doneNewer.workspaceId);
    const attention = await seedFinishedWorkspace("Ready to review");
    const failed = await seedMockAgentWorkspace({
      repoPrefix: "sidebar-ungrouped-",
      title: "Failed",
      initialPrompt: "Emit a synthetic turn failure.",
    });
    await failed.client.waitForFinish(failed.agentId, FINISH_MS);
    const needsInput = await seedMockAgentWorkspace({
      repoPrefix: "sidebar-ungrouped-",
      title: "Needs input",
      initialPrompt: "Emit synthetic questions.",
    });
    await waitForPendingQuestion(needsInput);
    const pinned = await seedFinishedWorkspace("Pinned");
    seeded.push(doneOlder, doneNewer, attention, failed, needsInput, pinned);

    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
      timeout: 30_000,
    });

    // Seed long-lived running and waiting workspaces once the app is open so they outlast startup.
    const running = await seedMockAgentWorkspace({
      repoPrefix: "sidebar-ungrouped-",
      title: "Working",
      initialPrompt: "Hold a running shell tool call for 120000ms.",
    });
    const waiting = await seedMockAgentWorkspace({
      repoPrefix: "sidebar-ungrouped-",
      title: "Waiting",
      initialPrompt: "Please start a background shell command for 120000ms.",
    });
    seeded.push(running, waiting);
    await running.client.waitForAgentUpsert(
      running.agentId,
      (snapshot) => snapshot.status === "running",
      FINISH_MS,
    );
    await waiting.client.waitForFinish(waiting.agentId, FINISH_MS);

    await selectSidebarGrouping(page, "none");
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    await pinWorkspaceFromSidebar(page, pinned.workspaceId);
    await selectSidebarSort(page, "status");

    await expect(page.locator('[data-testid^="sidebar-status-group-attention"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(0);
    await expectFlatListOrder(page, [
      needsInput,
      failed,
      attention,
      running,
      waiting,
      doneNewer,
      doneOlder,
    ]);

    // Live updates move rows immediately: clearing attention drops it to the top of done;
    // asking a question moves an older done row to the top of needs_input.
    await attention.client.clearWorkspaceAttention(attention.workspaceId);
    await expectFlatListOrder(page, [
      needsInput,
      failed,
      running,
      waiting,
      attention,
      doneNewer,
      doneOlder,
    ]);

    await doneOlder.client.sendAgentMessage(doneOlder.agentId, "Emit synthetic questions.");
    await waitForPendingQuestion(doneOlder);
    await expectFlatListOrder(page, [
      doneOlder,
      needsInput,
      failed,
      running,
      waiting,
      attention,
      doneNewer,
    ]);

    await page.reload();
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    expect(await readSidebarSortValue(page)).toContain("Status");
    await expectFlatListOrder(page, [
      doneOlder,
      needsInput,
      failed,
      running,
      waiting,
      attention,
      doneNewer,
    ]);
  });
});
