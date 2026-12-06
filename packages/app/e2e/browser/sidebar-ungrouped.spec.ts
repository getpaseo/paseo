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

interface RowEdges {
  rowLeft: number;
  rowRight: number;
  iconLeft: number;
}

/** Left and right edges of a workspace row's highlight, and the left edge of its project icon. */
async function readRowEdges(page: Page, workspaceId: string): Promise<RowEdges> {
  const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
  const icon = page.getByTestId(`sidebar-row-project-icon-${getServerId()}:${workspaceId}`);
  const rowBox = await row.boundingBox();
  const iconBox = await icon.boundingBox();
  if (!rowBox || !iconBox) throw new Error(`Row ${workspaceId} is not laid out`);
  return { rowLeft: rowBox.x, rowRight: rowBox.x + rowBox.width, iconLeft: iconBox.x };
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

  test("a flat-list row sits on the same left edge as a Pinned row; a status-group row stays indented", async ({
    page,
  }) => {
    const pinned = await seedFinishedWorkspace("Pinned one");
    const flat = await seedFinishedWorkspace("Flat one");
    seeded.push(pinned, flat);

    await gotoAppShell(page);
    await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
      timeout: 30_000,
    });
    await selectSidebarGrouping(page, "none");
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    await pinWorkspaceFromSidebar(page, pinned.workspaceId);
    await expectFlatListOrder(page, [flat]);

    const pinnedEdges = await readRowEdges(page, pinned.workspaceId);
    const flatEdges = await readRowEdges(page, flat.workspaceId);
    expect(flatEdges).toEqual(pinnedEdges);

    await selectSidebarGrouping(page, "status");
    await expect(page.getByTestId("sidebar-status-group-rows-all")).toHaveCount(0, {
      timeout: 30_000,
    });
    const grouped = await readRowEdges(page, flat.workspaceId);
    // The indent is padding inside the row: its highlight keeps the edges, the icon moves in.
    expect(grouped.rowLeft).toBe(pinnedEdges.rowLeft);
    expect(grouped.iconLeft).toBeGreaterThan(pinnedEdges.iconLeft);
  });

  test("a row's waiting count sits where it does in Status grouping, at the same row height", async ({
    page,
  }) => {
    const finished = await seedFinishedWorkspace("Finished");
    seeded.push(finished);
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

    const rowId = (workspace: MockAgentWorkspace) =>
      `sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`;
    const countId = `sidebar-workspace-waiting-count-${getServerId()}:${waiting.workspaceId}`;
    // The time label's text changes width as it ages ("now", then "1m"), so the count is placed
    // against the label, and the label against the row edge, rather than the count against the edge.
    const readCount = async () => {
      await expect(page.getByTestId(countId)).toBeVisible({ timeout: 30_000 });
      const row = await page.getByTestId(rowId(waiting)).boundingBox();
      const other = await page.getByTestId(rowId(finished)).boundingBox();
      const count = await page.getByTestId(countId).boundingBox();
      const time = await page
        .getByTestId(rowId(waiting))
        .getByTestId("sidebar-workspace-timestamp")
        .boundingBox();
      if (!row || !other || !count || !time) throw new Error("rows are not laid out");
      return {
        rowHeight: row.height,
        otherRowHeight: other.height,
        countToTimeGap: time.x - (count.x + count.width),
        timeToRowEdgeGap: row.x + row.width - (time.x + time.width),
        topInRow: count.y - row.y,
      };
    };

    await selectSidebarGrouping(page, "status");
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 30_000 });
    const inStatusGrouping = await readCount();
    await selectSidebarGrouping(page, "none");
    await expect(page.getByTestId("sidebar-status-group-rows-all")).toBeVisible({
      timeout: 30_000,
    });
    const inNone = await readCount();

    expect(inNone).toEqual(inStatusGrouping);
    expect(inNone.rowHeight).toBe(inNone.otherRowHeight);
  });
});
