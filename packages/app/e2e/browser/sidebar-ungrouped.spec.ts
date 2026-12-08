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
    expect(await listOfferedSidebarSorts(page)).toEqual(["created", "lastPrompt", "statusChange"]);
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
});
