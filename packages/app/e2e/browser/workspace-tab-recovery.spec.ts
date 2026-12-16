import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  closeWorkspaceAgentTab,
  createMockIdleAgent,
  expectWorkspaceTabHidden,
  expectWorkspaceTabVisible,
  fetchAgentArchivedAt,
  openWorkspaceWithAgents,
  selectWorkspaceAgentTab,
} from "../support/helpers/archive-tab";
import {
  expectArchivedAgentsMenu,
  seedArchivedAgents,
  showAllArchivedAgents,
} from "../support/helpers/archived-agents";
import { expectCommandCenterTab } from "../support/helpers/command-center";
import { openCompactWorkspaceMenu } from "../support/helpers/compact-workspace-scripts";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import { gotoWorkspace, openNewTabMenuWithShortcut } from "../support/helpers/launcher";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";

const REOPEN_WEB_SHORTCUT = "Alt+Shift+T";

async function expectAgentArchivedState(
  client: Parameters<typeof fetchAgentArchivedAt>[0],
  agentId: string,
  archived: boolean,
): Promise<void> {
  if (archived) {
    await expect.poll(() => fetchAgentArchivedAt(client, agentId)).not.toBeNull();
    return;
  }
  await expect.poll(() => fetchAgentArchivedAt(client, agentId)).toBeNull();
}

function batchArchivedTitles(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `Batch archived ${index + 1}`);
}

function acceptNextDialog(page: Page): Promise<void> {
  return page.waitForEvent("dialog").then((dialog) => dialog.accept());
}

async function openPlusMenu(page: Page): Promise<Locator> {
  const trigger = page
    .getByTestId("workspace-pane-main")
    .getByTestId("workspace-new-tab-button")
    .filter({ visible: true })
    .first();
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  await trigger.click();
  const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
  await expect(menu).toBeVisible({ timeout: 10_000 });
  return menu;
}

async function openFileTabFromExplorer(page: Page, filename: string): Promise<string> {
  await openFileExplorer(page);
  await openFileFromExplorer(page, filename);
  const testId = `workspace-tab-file_${filename}`;
  const tab = page.getByTestId(testId).filter({ visible: true }).first();
  await expect(tab).toBeVisible({ timeout: 10_000 });
  return testId;
}

async function measureNewTabLauncherBoxes(page: Page) {
  const panel = page.getByTestId("workspace-new-tab-panel").filter({ visible: true });
  await expect(panel).toBeVisible({ timeout: 15_000 });
  const launchers = panel.getByTestId("workspace-new-tab-launchers");
  const rows = launchers.locator('[data-new-tab-launcher-row="true"]');
  const count = await rows.count();
  expect(count).toBeGreaterThanOrEqual(3);
  const result: Array<{
    testId: string | null;
    x: number;
    y: number;
    width: number;
    height: number;
  }> = [];
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    const box = await row.boundingBox();
    if (!box) throw new Error(`Launcher row at index ${index} not laid out`);
    result.push({
      testId: await row.getAttribute("data-testid"),
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.width),
      height: Math.round(box.height),
    });
  }
  return result;
}

test.describe("tab recovery", () => {
  test("restores a closed agent from the desktop workspace header", async ({ page }, testInfo) => {
    const workspace = await seedWorkspace({ repoPrefix: "header-recovery-" });
    try {
      const agents = await Promise.all(
        ["Project planning", "Design review"].map((title) =>
          createMockIdleAgent(workspace.client, {
            cwd: workspace.repoPath,
            workspaceId: workspace.workspaceId,
            title,
          }),
        ),
      );
      await openWorkspaceWithAgents(page, [agents[0], agents[1]]);
      await selectWorkspaceAgentTab(page, agents[0].id);
      await closeWorkspaceAgentTab(page, agents[0].id);
      await expectWorkspaceTabHidden(page, agents[0].id);
      await expectAgentArchivedState(workspace.client, agents[0].id, true);
      await page.getByTestId("workspace-header-menu-trigger").click();
      const action = page.getByTestId("workspace-header-reopen-closed-tab");
      await expect(action).toBeVisible();
      await testInfo.attach("Reopen closed tab", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      await action.click();
      await expectAgentArchivedState(workspace.client, agents[0].id, false);
      await expect(page.getByTestId("workspace-header-menu")).toBeHidden();
    } finally {
      await workspace.cleanup();
    }
  });

  test("reopens closed agent and utility tabs, handles undo toast and bulk close, and skips terminals", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "tab-recovery-desktop-" });
    try {
      writeFileSync(path.join(workspace.repoPath, "NOTES.md"), "# Tab recovery test\n");
      const agentA = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Recovery Agent A",
      });
      const agentB = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Recovery Agent B",
      });

      await openWorkspaceWithAgents(page, [agentA, agentB]);
      const fileTabTestId = await openFileTabFromExplorer(page, "NOTES.md");

      await test.step("+ menu starts with Reopen closed tab disabled and shows Archived agents", async () => {
        const menu = await openPlusMenu(page);
        const reopenRow = menu.getByTestId("workspace-new-tab-menu-reopen-closed");
        await expect(reopenRow).toBeVisible();
        await expect(reopenRow).toHaveAttribute("aria-disabled", "true");
        await expect(menu.getByRole("menuitem", { name: /^Archived agents/ })).toBeVisible();
        await page.keyboard.press("Escape");
      });

      await test.step("closing a file tab enables Reopen closed tab and restores it from the + menu", async () => {
        const fileTab = page.getByTestId(fileTabTestId).filter({ visible: true }).first();
        await fileTab.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Close", exact: true }).click();
        await expect(page.getByTestId(fileTabTestId)).toHaveCount(0);

        const menu = await openPlusMenu(page);
        const reopenRow = menu.getByTestId("workspace-new-tab-menu-reopen-closed");
        await expect(reopenRow).not.toHaveAttribute("aria-disabled", "true");
        await reopenRow.click();

        await expect(
          page.getByTestId(fileTabTestId).filter({ visible: true }).first(),
        ).toHaveAttribute("aria-selected", "true");
      });

      await test.step("closing an agent tab shows Agent archived · Undo toast and Undo unarchives live", async () => {
        await selectWorkspaceAgentTab(page, agentA.id);
        await closeWorkspaceAgentTab(page, agentA.id);
        await expectWorkspaceTabHidden(page, agentA.id);
        await expectAgentArchivedState(workspace.client, agentA.id, true);

        const toast = page.getByTestId("agent-archived-toast");
        const toastText = page.getByText("Agent archived", { exact: true });
        const undoButton = page.getByRole("button", { name: /^Undo/ });
        await expect(toastText).toBeVisible({ timeout: 10_000 });
        await expect(undoButton).toBeVisible();
        const plusButton = page
          .getByTestId("workspace-pane-main")
          .getByTestId("workspace-new-tab-button")
          .filter({ visible: true })
          .first();
        const [toastBox, plusBox] = await Promise.all([
          toast.boundingBox(),
          plusButton.boundingBox(),
        ]);
        expect(toastBox).not.toBeNull();
        expect(plusBox).not.toBeNull();
        expect(toastBox!.y).toBeGreaterThanOrEqual(plusBox!.y + plusBox!.height + 8);
        await undoButton.click();

        await expectWorkspaceTabVisible(page, agentA.id);
        await expectAgentArchivedState(workspace.client, agentA.id, false);
      });

      await test.step("pressing the Reopen closed tab shortcut unarchives a closed agent live", async () => {
        await selectWorkspaceAgentTab(page, agentA.id);
        await closeWorkspaceAgentTab(page, agentA.id);
        await expectWorkspaceTabHidden(page, agentA.id);
        await expectAgentArchivedState(workspace.client, agentA.id, true);

        await page.keyboard.press(REOPEN_WEB_SHORTCUT);
        await expectWorkspaceTabVisible(page, agentA.id);
        await expectAgentArchivedState(workspace.client, agentA.id, false);
      });

      await test.step("closing a terminal tab is skipped by the closed-tab stack", async () => {
        const menu = await openPlusMenu(page);
        await menu.getByTestId("workspace-new-tab-menu-terminal").filter({ visible: true }).click();
        const terminalTab = page
          .getByTestId("workspace-pane-main")
          .locator('[data-testid^="workspace-tab-terminal_"]')
          .first();
        await expect(terminalTab).toBeVisible({ timeout: 15_000 });
        const confirmTerminal = acceptNextDialog(page);
        await terminalTab.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Close", exact: true }).click();
        await confirmTerminal;
        await expect(terminalTab).toHaveCount(0);

        const nextMenu = await openPlusMenu(page);
        await expect(nextMenu.getByTestId("workspace-new-tab-menu-reopen-closed")).toHaveAttribute(
          "aria-disabled",
          "true",
        );
        await page.keyboard.press("Escape");
      });

      await test.step("bulk Close other tabs shows ONE toast with agent count and restores batch on Undo", async () => {
        const menu = await openPlusMenu(page);
        await menu.getByTestId("workspace-new-tab-menu-agent").filter({ visible: true }).click();
        const keepDraft = page
          .getByTestId("workspace-pane-main")
          .locator('[data-testid^="workspace-tab-draft_"]')
          .first();
        await expect(keepDraft).toBeVisible({ timeout: 10_000 });
        const confirmBulk = acceptNextDialog(page);
        await keepDraft.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Close other tabs", exact: true }).click();
        await confirmBulk;

        await expectWorkspaceTabHidden(page, agentA.id);
        await expectWorkspaceTabHidden(page, agentB.id);
        await expect(page.getByText("2 agents archived", { exact: true })).toHaveCount(1);

        await page.getByRole("button", { name: /^Undo/ }).click();
        await expectWorkspaceTabVisible(page, agentA.id);
        await expectWorkspaceTabVisible(page, agentB.id);
        await expectAgentArchivedState(workspace.client, agentA.id, false);
        await expectAgentArchivedState(workspace.client, agentB.id, false);
      });

      await test.step("+ menu Archived agents submenu opens existing page and Show all", async () => {
        const extra = await seedArchivedAgents(workspace.client, {
          cwd: workspace.repoPath,
          workspaceId: workspace.workspaceId,
          titles: ["Archived Submenu One"],
        });
        const menu = await openPlusMenu(page);
        await menu.getByRole("menuitem", { name: /^Archived agents/ }).click();
        await expectArchivedAgentsMenu(page, [extra[0]!.title ?? "Archived Submenu One"]);
        const commandCenter = await showAllArchivedAgents(page);
        await expectCommandCenterTab(commandCenter, "Archived");
        await page.keyboard.press("Escape");
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("empty new-tab screen renders 0, 2, and 25 (capped at 3 + Show all) archived agents with 0px launcher shift", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const workspace = await seedWorkspace({ repoPrefix: "tab-recovery-launcher-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await openNewTabMenuWithShortcut(page);

      const panel = page.getByTestId("workspace-new-tab-panel").filter({ visible: true });
      await expect(panel.getByText("Archived agents", { exact: true })).toHaveCount(0);
      const baseline = await measureNewTabLauncherBoxes(page);

      await test.step("2 archived agents render 2 rows without Show all and 0px shift", async () => {
        await seedArchivedAgents(workspace.client, {
          cwd: workspace.repoPath,
          workspaceId: workspace.workspaceId,
          titles: ["Alpha archived", "Beta archived"],
        });
        await page.reload();
        await expect(panel).toBeVisible({ timeout: 30_000 });
        const archivedRows = panel.locator(
          '[data-testid="workspace-new-tab-archived-group"] [data-new-tab-launcher-row="true"]',
        );
        await expect(archivedRows).toHaveCount(2, { timeout: 15_000 });
        await expect(panel.getByTestId("workspace-new-tab-archived-show-all")).toHaveCount(0);
        expect(await measureNewTabLauncherBoxes(page)).toEqual(baseline);
      });

      await test.step("25 archived agents cap at 3 rows with Show all and 0px shift", async () => {
        const titles = batchArchivedTitles(23);
        await seedArchivedAgents(workspace.client, {
          cwd: workspace.repoPath,
          workspaceId: workspace.workspaceId,
          titles,
        });
        await page.reload();
        await expect(panel).toBeVisible({ timeout: 30_000 });
        const archivedRows = panel.locator(
          '[data-testid="workspace-new-tab-archived-group"] [data-new-tab-launcher-row="true"]',
        );
        await expect(archivedRows).toHaveCount(3, { timeout: 15_000 });
        const showAll = panel.getByTestId("workspace-new-tab-archived-show-all");
        await expect(showAll).toBeVisible();
        expect(await measureNewTabLauncherBoxes(page)).toEqual(baseline);
        const thirdRowBox = await archivedRows.nth(2).boundingBox();
        expect(thirdRowBox).not.toBeNull();
        expect(thirdRowBox!.y + thirdRowBox!.height).toBeLessThanOrEqual(800);

        await showAll.click();
        const commandCenter = page.getByTestId("command-center-panel");
        await expect(commandCenter).toBeVisible({ timeout: 15_000 });
        await expectCommandCenterTab(commandCenter, "Archived");
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("compact phone tab recovery", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("shows Agent archived · Undo toast without shortcut hint and places Reopen closed tab in the ... sheet", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "tab-recovery-phone-" });
    try {
      const agent = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Mobile Recovery Agent",
      });
      await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
      await expect(page.getByTestId("workspace-tab-switcher-trigger")).toBeVisible({
        timeout: 30_000,
      });

      // Close agent from compact tab switcher menu.
      await page.getByTestId("workspace-tab-switcher-trigger").click();
      await page
        .getByRole("button", { name: /Open menu for Mobile Recovery Agent/i })
        .first()
        .click();
      await page.getByRole("menuitem", { name: "Close", exact: true }).click();

      const toast = page.getByText("Agent archived", { exact: true });
      const undo = page.getByRole("button", { name: "Undo", exact: true });
      await expect(toast).toBeVisible({ timeout: 10_000 });
      await expect(undo).toBeVisible();
      await expect(undo).toHaveText("Undo");
      await expectAgentArchivedState(workspace.client, agent.id, true);

      // Dismiss the tab switcher sheet by tapping the backdrop near the top edge, then open `...`.
      const backdrop = page.getByRole("button", { name: "Bottom sheet backdrop" });
      await expect(backdrop.first()).toBeVisible();
      await backdrop.first().click({ position: { x: 20, y: 80 } });
      await expect(backdrop).toHaveCount(0);
      await openCompactWorkspaceMenu(page);
      const reopenRow = page.getByTestId("workspace-header-reopen-closed-tab");
      const archivedRow = page.getByRole("menuitem", { name: /^Archived agents/ });
      await expect(reopenRow).toBeVisible();
      await expect(archivedRow).toBeVisible();
      await reopenRow.click();

      await expectAgentArchivedState(workspace.client, agent.id, false);
    } finally {
      await workspace.cleanup();
    }
  });
});
