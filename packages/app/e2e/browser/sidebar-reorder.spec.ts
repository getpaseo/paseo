import { dragTabAfter, openIndependentCompactClient } from "../support/helpers/shared-order";
import { gotoWorkspace } from "../support/helpers/launcher";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import {
  openMobileAgentSidebar,
  expectMobileAgentSidebarVisible,
} from "../support/helpers/sidebar";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { getServerId } from "../support/helpers/server-id";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { tapSheetBackdrop } from "../support/helpers/sheet";

async function rowTestIds(rows: Locator) {
  return rows.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-testid")),
  );
}

async function visibleBoundingBox(row: Locator) {
  const box = await row.boundingBox();
  if (!box) throw new Error("Expected a visible draggable row");
  return box;
}

async function quickDragFirstRowAfterSecond(
  rows: Locator,
  pressRow: (rows: Locator) => Promise<void>,
) {
  await expect(rows).toHaveCount(2);
  const before = await rowTestIds(rows);
  const sourceBox = await visibleBoundingBox(rows.nth(0));
  const targetBox = await visibleBoundingBox(rows.nth(1));

  const page = rows.page();
  const source = { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 };
  const target = { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height / 2 };

  await page.mouse.move(source.x, source.y);
  const trailingScrim = rows.nth(0).getByTestId("sidebar-workspace-trailing-scrim");
  await pressRow(rows);
  await page.mouse.move(source.x, source.y + 7);
  await expect(trailingScrim).toHaveCount(0);
  await page.mouse.move(target.x, target.y, { steps: 4 });
  await finishSidebarDrag(page);

  await expect.poll(() => rowTestIds(rows)).toEqual([before[1], before[0]]);
}

async function finishSidebarDrag(page: Page): Promise<void> {
  await page.mouse.up();
  // dnd-kit's pointer sensor keeps its document click blocker for 50 ms after drop.
  // Row order updates before that blocker is removed; wait before the next user action.
  await page.waitForTimeout(60);
}

async function captureOrderingScreenshot(page: Page, info: TestInfo, name: string): Promise<void> {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path });
  await info.attach(name, { path, contentType: "image/png" });
}

async function agentTabIds(page: Page): Promise<Array<string | null>> {
  return rowTestIds(
    page.locator('[data-testid^="workspace-tab-agent_"]').filter({ visible: true }),
  );
}

async function compactAgentTabIds(page: Page): Promise<Array<string | null>> {
  const ids = await rowTestIds(
    page
      .locator('[data-testid^="workspace-tab-menu-agent_"][data-testid$="-trigger"]')
      .filter({ visible: true }),
  );
  return ids.map(
    (id) => id?.replace("workspace-tab-menu-", "workspace-tab-").replace(/-trigger$/, "") ?? null,
  );
}

async function openCompactTabs(page: Page): Promise<void> {
  await page.getByTestId("workspace-tab-switcher-trigger").click();
  await expect(page.getByTestId("workspace-tab-switcher-new-terminal")).toBeInViewport({
    ratio: 1,
  });
}

async function closeCompactTabs(page: Page): Promise<void> {
  await page
    .getByRole("button", { name: "Bottom sheet backdrop" })
    .click({ position: { x: 10, y: 10 } });
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
}

test("manual workspace, pinned and tab reorder propagate to an independent compact client and survive reload", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const seed = await seedWorkspace({ repoPrefix: "shared-order-", title: "First" });
  let secondContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    const created = await seed.client.createWorkspace({
      source: { kind: "directory", path: seed.repoPath, projectId: seed.projectId },
      title: "Second",
    });
    if (!created.workspace) throw new Error(created.error ?? "Workspace creation failed");
    const a = await seed.client.createAgent({
      provider: "mock",
      cwd: seed.repoPath,
      workspaceId: seed.workspaceId,
      title: "Agent A",
    });
    const b = await seed.client.createAgent({
      provider: "mock",
      cwd: seed.repoPath,
      workspaceId: seed.workspaceId,
      title: "Agent B",
    });
    const c = await seed.client.createAgent({
      provider: "mock",
      cwd: seed.repoPath,
      workspaceId: seed.workspaceId,
      title: "Agent C",
    });
    const d = await seed.client.createAgent({
      provider: "mock",
      cwd: seed.repoPath,
      workspaceId: seed.workspaceId,
      title: "Agent D",
    });
    await gotoWorkspace(page, seed.workspaceId);
    await waitForSidebarHydration(page);
    const independent = await openIndependentCompactClient({ browser, page });
    secondContext = independent.context;
    const compact = independent.page;
    await expect.poll(() => agentTabIds(page)).toHaveLength(4);
    const beforeTabs = await agentTabIds(page);
    await openCompactTabs(compact);
    await expect.poll(() => compactAgentTabIds(compact)).toEqual(beforeTabs);
    await closeCompactTabs(compact);
    const workspaceSelector = `[data-testid="sidebar-workspace-row-${getServerId()}:${seed.workspaceId}"], [data-testid="sidebar-workspace-row-${getServerId()}:${created.workspace.id}"]`;
    const rows = page.locator(workspaceSelector);
    await selectWorkspaceSort(page, "Manual");
    const beforeRows = await rowTestIds(rows);
    await quickDragFirstRowAfterSecond(rows, pressWorkspaceRow);
    const sharedRows = beforeRows.toReversed();
    const initialTabs = await agentTabIds(page);
    expect(initialTabs).toEqual(
      expect.arrayContaining([a, b, c, d].map((agent) => `workspace-tab-agent_${agent.id}`)),
    );
    const movedTabs = [initialTabs[0], initialTabs[3], initialTabs[1], initialTabs[2]];
    await dragTabAfter({ page, sourceTestId: initialTabs[3]!, targetTestId: initialTabs[0]! });
    await expect.poll(() => agentTabIds(page)).toEqual(movedTabs);
    await openCompactTabs(compact);
    await expect.poll(() => compactAgentTabIds(compact)).toEqual(movedTabs);
    await captureOrderingScreenshot(page, testInfo, "desktop-shared-tab-order");
    await captureOrderingScreenshot(compact, testInfo, "compact-shared-tab-order");
    await compact.reload();
    await openCompactTabs(compact);
    await expect.poll(() => compactAgentTabIds(compact)).toEqual(movedTabs);
    await closeCompactTabs(compact);
    await openMobileAgentSidebar(compact);
    await expectMobileAgentSidebarVisible(compact);
    await selectWorkspaceSort(compact, "Manual", { compact: true });
    await expect.poll(() => rowTestIds(compact.locator(workspaceSelector))).toEqual(sharedRows);
    await captureOrderingScreenshot(compact, testInfo, "compact-shared-workspace-order");
    await quickDragFirstRowAfterSecond(compact.locator(workspaceSelector), pressWorkspaceRow);
    await expect.poll(() => rowTestIds(rows)).toEqual(beforeRows);
    await seed.client.setWorkspacePinned(seed.workspaceId, true);
    await seed.client.setWorkspacePinned(created.workspace.id, true);
    const pinnedBefore = await rowTestIds(rows);
    await quickDragFirstRowAfterSecond(rows, pressWorkspaceRow);
    await expect
      .poll(() => rowTestIds(compact.locator(workspaceSelector)))
      .toEqual(pinnedBefore.toReversed());
    await captureOrderingScreenshot(compact, testInfo, "compact-shared-pinned-order");
    await independent.setOffline({ offline: true });
    const offlineRows = compact.locator(workspaceSelector);
    const beforeOfflineMove = await rowTestIds(offlineRows);
    await quickDragFirstRowAfterSecond(offlineRows, pressWorkspaceRow);
    await expect.poll(() => rowTestIds(rows)).toEqual(beforeOfflineMove);
    await independent.setOffline({ offline: false });
    await expect
      .poll(() => rowTestIds(rows), { timeout: 30_000 })
      .toEqual(beforeOfflineMove.toReversed());
    await captureOrderingScreenshot(compact, testInfo, "compact-offline-shared-pinned-order");
  } finally {
    await secondContext?.close();
    await seed.cleanup();
  }
});
test("tab drags keep their order when moved between split panes", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 900 });
  const seed = await seedWorkspace({ repoPrefix: "shared-order-split-" });
  let secondContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    for (const title of ["First", "Second", "Third"]) {
      await seed.client.createAgent({
        provider: "mock",
        cwd: seed.repoPath,
        workspaceId: seed.workspaceId,
        title,
      });
    }
    await gotoWorkspace(page, seed.workspaceId);
    await expect.poll(() => agentTabIds(page)).toHaveLength(3);
    const ids = await agentTabIds(page);
    const independent = await openIndependentCompactClient({ browser, page });
    secondContext = independent.context;
    await openCompactTabs(independent.page);
    await expect.poll(() => compactAgentTabIds(independent.page)).toEqual(ids);
    await closeCompactTabs(independent.page);
    await runWorkspaceActionFromCommandCenter(page, "Split pane right");
    const emptyPane = page
      .getByTestId("split-group-child")
      .filter({
        has: page.getByTestId("workspace-new-tab-panel"),
      })
      .first();
    await expect(emptyPane).toBeVisible();
    const source = page.getByTestId(ids[2]!).filter({ visible: true });
    const sourceBox = await source.boundingBox();
    const paneBox = await emptyPane.boundingBox();
    if (!sourceBox || !paneBox) throw new Error("Expected source and target pane");
    await page.mouse.move(sourceBox.x + 20, sourceBox.y + sourceBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(sourceBox.x + 32, sourceBox.y + sourceBox.height / 2);
    await page.mouse.move(paneBox.x + paneBox.width / 2, paneBox.y + paneBox.height / 2, {
      steps: 20,
    });
    await page.mouse.up();
    const targetPane = page
      .getByTestId("split-group-child")
      .filter({ has: page.getByTestId(ids[2]!) });
    await expect(targetPane).toBeVisible();
    await openCompactTabs(independent.page);
    const beforeMove = await compactAgentTabIds(independent.page);
    await closeCompactTabs(independent.page);
    await dragTabAfter({ page, sourceTestId: ids[0]!, targetTestId: ids[2]! });
    await expect
      .poll(() => rowTestIds(targetPane.locator('[data-testid^="workspace-tab-agent_"]')))
      .toEqual([ids[2], ids[0]]);
    await openCompactTabs(independent.page);
    const targetOrder = [ids[2], ids[0]];
    const expected = beforeMove.map((id) =>
      id === ids[0] || id === ids[2] ? targetOrder.shift()! : id,
    );
    await expect.poll(() => compactAgentTabIds(independent.page)).toEqual(expected);
    await page.reload();
    await expect
      .poll(() => rowTestIds(targetPane.locator('[data-testid^="workspace-tab-agent_"]')))
      .toEqual([ids[2], ids[0]]);
  } finally {
    await secondContext?.close();
    await seed.cleanup();
  }
});

async function selectWorkspaceSort(
  page: Page,
  name: "Manual" | "Created" | "Last prompt",
  options?: { compact: true },
) {
  await page.getByTestId("sidebar-display-preferences-menu").click();
  await page.getByRole("menuitem", { name: /^Sort/ }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  if (options?.compact) {
    await tapSheetBackdrop(page);
    await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
  }
}

async function pressWorkspaceRow(rows: Locator) {
  const solidScrimStop = rows
    .nth(0)
    .getByTestId("sidebar-workspace-trailing-scrim")
    .locator("stop")
    .nth(1);
  const hoverScrimColor = await solidScrimStop.getAttribute("stop-color");
  await rows.page().mouse.down();
  await expect.poll(() => solidScrimStop.getAttribute("stop-color")).not.toBe(hoverScrimColor);
}
