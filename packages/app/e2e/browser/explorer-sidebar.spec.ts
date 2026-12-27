import { writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { expectComposerText } from "../support/helpers/composer";
import {
  getOrInstallDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import { openFileFromExplorer } from "../support/helpers/file-explorer";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { gotoWorkspace, pressNewTabShortcut } from "../support/helpers/launcher";
import {
  buildAgentRoute,
  openAgentRoute,
  seedMockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { openGlobalNewWorkspaceComposer } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import {
  withInstalledDirectoryPlugins,
  type DirectoryPluginDefinition,
} from "../support/helpers/plugin-fixture";
import { installLocalDesktopHost } from "../support/helpers/local-desktop-host";
import { waitForWorkspaceInReplicaCache } from "../support/helpers/replica-cache-storage";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { clickSettingsBackToWorkspace, openSettingsSection } from "../support/helpers/settings";
import { openWorkspaceFromSidebar, workspaceRowTestId } from "../support/helpers/sidebar";
import {
  readWorkspaceFrame,
  recordWorkspaceFrames,
  type WorkspaceFrame,
} from "../support/helpers/workspace-switch-frames";
import {
  savedExplorerDraftTabs,
  seedCorruptedWorkspaceLayout,
} from "../support/helpers/workspace-layout";
import {
  dragChipTo,
  dragTabIntoExplorer,
  ensureExplorerSidebar,
  openChangesTreePanel,
  openFilesPanel,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

const LAYOUT_VIEWPORTS = {
  compact: { width: 390, height: 844 },
  wide: { width: 1280, height: 900 },
};

function visible(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true });
}

function explorerSidebar(page: Page): Locator {
  return visible(page, "workspace-explorer-sidebar");
}

function explorerTabRow(page: Page): Locator {
  return explorerSidebar(page).getByTestId("workspace-tabs-row");
}

function mainTabRow(page: Page): Locator {
  return page
    .locator('[data-testid^="workspace-pane-"]')
    .getByTestId("workspace-tabs-row")
    .filter({ visible: true });
}

function agentTabChip(page: Page, agentId: string): Locator {
  return visible(page, `workspace-tab-agent_${agentId}`);
}

function draftTabChip(page: Page): Locator {
  return page.locator('[data-testid^="workspace-tab-draft_"]').filter({ visible: true });
}

// The previous layout stays on screen for a few renders after the resize. Wait for the shell to
// switch so the next step reads the layout it resized to.
async function resizeToLayout(page: Page, layout: keyof typeof LAYOUT_VIEWPORTS): Promise<void> {
  await page.setViewportSize(LAYOUT_VIEWPORTS[layout]);
  await expect(page.getByTestId(`${layout}-shell`)).toBeVisible();
}

async function readAppliedTheme(page: Page, target?: Locator): Promise<string> {
  if (target) {
    return target.evaluate((element) => {
      const style = getComputedStyle(element);
      return `${style.color}|${style.backgroundColor}`;
    });
  }
  return page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--colors-surface0").trim(),
  );
}

async function cycleWorkspaceTheme(page: Page, target?: Locator): Promise<void> {
  const before = await readAppliedTheme(page, target);
  await page.keyboard.press("Control+Alt+t");
  await expect.poll(() => readAppliedTheme(page, target)).not.toBe(before);
}

function readTabIds(tabRow: Locator): Promise<Array<string | null>> {
  return tabRow
    .locator('[data-testid^="workspace-tab-"]:not([data-testid^="workspace-tab-context-"])')
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
}

async function expectTabIds(tabRow: Locator, expected: Array<string | null>): Promise<void> {
  await expect.poll(() => readTabIds(tabRow)).toEqual(expected);
}

function expectTerminalBeforeDiff(entries: string[]): void {
  expect(entries.findIndex((entry) => entry.startsWith("Terminal"))).toBeLessThan(
    entries.findIndex((entry) => entry.startsWith("Diff")),
  );
}

async function openExplorerMenu(page: Page): Promise<Locator> {
  const explorer = await ensureExplorerSidebar(page);
  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  const menu = visible(page, "workspace-new-tab-menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function launchExplorerPanel(page: Page, name: string | RegExp): Promise<void> {
  const menu = await openExplorerMenu(page);
  await menu.getByRole("menuitem", { name, exact: true }).click();
  await expect(menu).not.toBeVisible();
}

async function launchSingletonExplorerPanel(page: Page, name: string): Promise<void> {
  await launchExplorerPanel(page, new RegExp(`^${name}`));
  const menu = await openExplorerMenu(page);
  await expect(menu.getByRole("menuitem", { name: new RegExp(`^${name}`) })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

async function closeExplorerFilesFromContextMenu(page: Page): Promise<void> {
  const explorer = explorerSidebar(page);
  const files = explorer.getByRole("button", { name: "Browse workspace files", exact: true });
  await files.hover();
  await expect(explorer.getByTestId("workspace-files-close")).toHaveCount(0);
  await explorer.getByTestId("workspace-tab-changes_tree").hover();
  await expect(explorer.getByTestId("workspace-working-diff-close-changes_tree")).toHaveCount(0);
  await files.click({ button: "right", position: { x: 12, y: 13 } });
  await page.getByRole("menuitem", { name: "Close", exact: true }).click();
  await expect(files).toHaveCount(0);
}

async function expectWorkspaceCloseOnHover(page: Page): Promise<void> {
  const main = page.getByTestId("workspace-pane-main");
  const tab = main.locator('[data-testid^="workspace-tab-"][aria-selected="true"]');
  const close = main.getByRole("button", { name: "Close", exact: true });
  await explorerSidebar(page).hover();
  await expect
    .poll(() => close.evaluate((element) => element.checkVisibility({ opacityProperty: true })))
    .toBe(false);
  await tab.hover();
  await expect
    .poll(() => close.evaluate((element) => element.checkVisibility({ opacityProperty: true })))
    .toBe(true);
}

async function closeOtherExplorerTabs(page: Page): Promise<void> {
  const files = explorerSidebar(page).getByRole("button", {
    name: "Browse workspace files",
    exact: true,
  });
  await files.click({ button: "right", position: { x: 12, y: 13 } });
  const confirmation = page.waitForEvent("dialog").then((dialog) => {
    expect(dialog.message()).toContain("close 1 tab");
    return dialog.accept();
  });
  await page.getByRole("menuitem", { name: "Close other tabs", exact: true }).click();
  await confirmation;
}

async function openExplorerAgentDraft(page: Page): Promise<void> {
  await launchExplorerPanel(page, /^Agent/);
  await expect(explorerSidebar(page).getByRole("textbox").first()).toBeVisible();
}

async function revealPhoneExplorer(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open Explorer sidebar", exact: true }).click();
  await expect(explorerSidebar(page)).toBeVisible();
  await expect(
    explorerSidebar(page).getByRole("button", { name: "Close Explorer sidebar", exact: true }),
  ).toBeInViewport({ ratio: 1 });
}

async function reorderCompactExplorerTabs(page: Page): Promise<void> {
  const explorer = explorerSidebar(page);
  const files = explorer.getByTestId("workspace-tab-files");
  const changes = explorer.getByTestId("workspace-tab-changes_tree");
  const source = await changes.boundingBox();
  const target = await files.boundingBox();
  if (!source || !target) throw new Error("Explorer tabs must be visible to reorder");
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(source.x + source.width / 2 - 12, source.y + source.height / 2);
  await page.mouse.move(target.x + 3, target.y + target.height / 2, { steps: 20 });
  await page.mouse.up();
  await expect
    .poll(() => readTabIds(explorer.getByTestId("workspace-tabs-row")))
    .toEqual(["workspace-tab-changes_tree", "workspace-tab-files"]);
}

async function toggleCommentInMainEditor(page: Page): Promise<void> {
  const editor = page.getByLabel("Source editor for comment.cs").getByRole("textbox");
  await expect(editor).toBeVisible();
  await editor.press(process.platform === "darwin" ? "Meta+Slash" : "Control+Slash");
  await expect(editor).toHaveText("// public class Example {}");
}

async function restoreHostConnection(gate: DaemonWebSocketGate): Promise<void> {
  gate.holdNextServerMessage("status");
  gate.restore();
  await gate.waitForHeldServerMessage("status");
  gate.releaseHeldServerMessage("status");
}

function panelPluginDefinition(id: string, title: string): DirectoryPluginDefinition {
  return {
    id,
    source: `
import React from "react";
import { Text } from "react-native";
export default function contribute(client) {
  client.addWorkspacePanel({ id: "review", title: ${JSON.stringify(title)}, icon: "Blocks", context: "workspace", locations: ["workspace", "explorer"], Component: ({ workspaceId }) => <Text>{${JSON.stringify(title)} + " workspace " + workspaceId}</Text> });
  client.addWorkspacePanel({ id: "summary", title: ${JSON.stringify(`${title} summary`)}, icon: "Blocks", context: "workspace", locations: ["explorer"], Component: () => <Text>Summary content</Text> });
  client.addWorkspacePanel({ id: "main", title: ${JSON.stringify(`${title} main only`)}, icon: "Blocks", context: "workspace", Component: () => null });
  client.addWorkspacePanel({ id: "agent", title: ${JSON.stringify(`${title} agent`)}, icon: "Blocks", context: "agent", locations: ["explorer"], Component: () => null });
  return () => {};
}`,
  };
}

async function runExplorerPanelPluginJourney(
  page: Page,
  workspace: SeededWorkspace,
): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoWorkspace(page, workspace.workspaceId);
  await approveClientPluginsInUi(page, ["explorer-review", "explorer-other"]);

  await test.step("the + menu offers compatible workspace panels", async () => {
    const menu = await openExplorerMenu(page);
    await expect(menu.getByRole("menuitem", { name: "Review", exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Review agent", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: "Review main only", exact: true })).toHaveCount(
      0,
    );
    await page.keyboard.press("Escape");
  });

  await test.step("the + menu opens a workspace panel in Explorer", async () => {
    const menu = await openExplorerMenu(page);
    await expect(menu.getByRole("menuitem", { name: "Review", exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Other review", exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Review summary", exact: true })).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: "Other review summary", exact: true }),
    ).toBeVisible();
    await menu.getByRole("menuitem", { name: "Review", exact: true }).click();
    await expect(
      page.getByText(`Review workspace ${workspace.workspaceId}`, { exact: true }),
    ).toBeVisible();
  });

  await test.step("different panels and plugins keep independent selection and closing", async () => {
    await launchExplorerPanel(page, "Other review");
    await expect(
      page.getByText(`Other review workspace ${workspace.workspaceId}`, { exact: true }),
    ).toBeVisible();
    await launchExplorerPanel(page, "Review summary");
    const tabs = explorerTabRow(page);
    await expect(tabs.getByRole("button", { name: "Review", exact: true })).toBeVisible();
    await expect(tabs.getByRole("button", { name: "Other review", exact: true })).toBeVisible();
    await expect(tabs.getByRole("button", { name: "Review summary", exact: true })).toBeVisible();
    await tabs
      .getByRole("button", { name: "Review", exact: true })
      .click({ button: "right", position: { x: 12, y: 13 } });
    await page.getByRole("menuitem", { name: "Close", exact: true }).click();
    await expect(tabs.getByRole("button", { name: "Review", exact: true })).toHaveCount(0);
    await expect(tabs.getByRole("button", { name: "Other review", exact: true })).toBeVisible();
    await expect(tabs.getByRole("button", { name: "Review summary", exact: true })).toBeVisible();
    const files = tabs.getByRole("button", { name: "Browse workspace files", exact: true });
    await expect(files).toHaveCount(1);
    const menu = await openExplorerMenu(page);
    await expect(menu.getByRole("menuitem", { name: /^Files/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await files.click({ button: "right", position: { x: 12, y: 13 } });
    await page.getByRole("menuitem", { name: "Close", exact: true }).click();
    await expect(files).toHaveCount(0);
    await launchExplorerPanel(page, /^Files/);
    await expect(files).toHaveCount(1);
    const restoredMenu = await openExplorerMenu(page);
    await expect(restoredMenu.getByRole("menuitem", { name: /^Files/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  await test.step("focusing an agent does not add agent panels to Explorer", async () => {
    const agent = await workspace.client.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Focused agent",
      model: "ten-second-stream",
      modeId: "load-test",
    });
    await page.goto(buildAgentRoute(workspace.workspaceId, agent.id));
    await expect(agentTabChip(page, agent.id)).toHaveAttribute("aria-selected", "true");
    const menu = await openExplorerMenu(page);
    await expect(menu.getByRole("menuitem", { name: "Review agent", exact: true })).toHaveCount(0);
    await expect(
      menu.getByRole("menuitem", { name: "Other review agent", exact: true }),
    ).toHaveCount(0);
    await menu.getByRole("menuitem", { name: "Review", exact: true }).click();
    await expect(
      page.getByText(`Review workspace ${workspace.workspaceId}`, { exact: true }),
    ).toBeVisible();
  });
}

function readPersistedPanelState(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem("panel-state"));
}

/** Seed exactly what a pre-pane build wrote after the user opened the sidebar once. */
async function seedRetiredSidebarState(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem(
      "panel-state",
      JSON.stringify({
        version: 14,
        state: {
          desktop: { agentListOpen: true, fileExplorerOpen: true, focusModeEnabled: false },
          explorerTab: "changes",
          explorerTabByCheckout: {},
          expandedPathsByWorkspace: {},
          diffCollapsedFoldersByWorkspace: {},
          collapsedFilePathsByWorkspace: {},
          sidebarWidth: 340,
          explorerWidth: 400,
          explorerSortOption: "name",
          explorerShowHiddenFiles: true,
          treeRailWidth: 320,
        },
      }),
    );
  });
}

async function selectExplorerChanges(page: Page): Promise<void> {
  await openChangesTreePanel(page);
  await expect(visible(page, "changes-tree-panel").first()).toBeVisible();
}

async function closeSeededDraftInMainPane(page: Page): Promise<void> {
  const chip = draftTabChip(page).first();
  await chip.hover();
  await page
    .locator('[data-testid^="workspace-draft-close-"]')
    .filter({ visible: true })
    .first()
    .click();
  await expect(draftTabChip(page)).toHaveCount(0, { timeout: 15_000 });
}

function newTabPaneChild(page: Page): Locator {
  return page
    .getByTestId("split-group-child")
    .filter({ has: page.getByTestId("workspace-new-tab-panel") })
    .first();
}

async function emptyPaneDropBox(page: Page) {
  const paneChild = newTabPaneChild(page);
  await expect(paneChild).toBeVisible({ timeout: 15_000 });
  const box = await paneChild.boundingBox();
  if (!box) throw new Error("New tab pane has no bounding box");
  return box;
}

async function paneDropBoxContainingChip(page: Page, chip: Locator) {
  const paneChild = page.getByTestId("split-group-child").filter({ has: chip }).first();
  await expect(paneChild).toBeVisible({ timeout: 15_000 });
  const box = await paneChild.boundingBox();
  if (!box) throw new Error("Pane has no bounding box");
  return box;
}

async function closeOnlyDraft(page: Page): Promise<void> {
  await draftTabChip(page).hover();
  await page.getByRole("button", { name: "Close", exact: true }).click();
}

async function moveOnlyDraftIntoRightSplit(page: Page): Promise<void> {
  await mainTabRow(page).getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Split pane right/ }).click();
  const target = await emptyPaneDropBox(page);
  await dragChipTo(page, draftTabChip(page), {
    x: target.x + target.width / 2,
    y: target.y + target.height / 2,
  });
  await expect(mainTabRow(page)).toHaveCount(1);
}

async function expectNewLauncher(page: Page): Promise<void> {
  await expect(
    page.getByTestId("workspace-new-tab-panel").getByRole("button", { name: "Agent", exact: true }),
  ).toBeVisible();
  await expect(draftTabChip(page)).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message agent..." })).toHaveCount(0);
  await expect(page.getByText("Paseo ran into a problem.", { exact: true })).toHaveCount(0);
}

async function openAgentDraftFromLauncher(page: Page): Promise<void> {
  await expectNewLauncher(page);
  await page
    .getByTestId("workspace-new-tab-panel")
    .getByRole("button", { name: "Agent", exact: true })
    .click();
  await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeVisible();
}

test.describe("Explorer sidebar", () => {
  test("starts with Files and Changes, manages Explorer tabs and context menus, and accepts dragged agents", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-sidebar-defaults-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      const main = page.getByTestId("workspace-pane-main");
      const mainTabRowInPane = main.getByTestId("workspace-tabs-row");
      const mainTabIdsBefore = await readTabIds(mainTabRowInPane);
      const explorer = await ensureExplorerSidebar(page);

      await test.step("starts with Files and Changes, switches views, and toggles without changing main", async () => {
        await expect(explorer.getByTestId("workspace-tab-files")).toBeVisible();
        await expect(explorer.getByTestId("workspace-tab-changes_tree")).toBeVisible();
        await expect(explorer.getByTestId("workspace-new-tab-button")).toHaveCount(1);

        await openFilesPanel(page);
        await expect(
          explorer.getByRole("button", { name: "Browse workspace files", exact: true }),
        ).toHaveAttribute("aria-selected", "true");
        await expect(explorer.getByTestId("file-explorer-tree-scroll")).toBeVisible();

        await explorer.getByTestId("workspace-tab-changes_tree").click();
        await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible();

        await page.getByTestId("workspace-explorer-toggle").first().click();
        await expect(explorerSidebar(page)).toHaveCount(0);
        await expectTabIds(mainTabRowInPane, mainTabIdsBefore);

        await ensureExplorerSidebar(page);
        await openFilesPanel(page);
      });

      await test.step("Explorer's + menu excludes Agent duplicates and terminal profiles", async () => {
        await explorer.getByRole("button", { name: "New tab", exact: true }).click();
        const menu = visible(page, "workspace-new-tab-menu");
        await expect(menu).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: /^Agent/ })).toHaveCount(1);
        await expect(menu.getByRole("menuitem", { name: /^Files/ })).toHaveCount(0);
        await expect(menu.getByRole("menuitem", { name: /^Changes/ })).toHaveCount(0);
        await expect(menu.getByRole("menuitem", { name: /^Terminal/ })).toBeVisible();
        const entries = await menu.getByRole("menuitem").allTextContents();
        expectTerminalBeforeDiff(entries);
        await page.keyboard.press("Escape");

        await main.getByTestId("workspace-new-tab-button").click();
        await expect(menu).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: /^Agent/ })).toBeVisible();
        await expect(menu.getByText("Terminal profiles", { exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
      });

      await test.step("Files and Changes omit X, and + restores Files after context-menu close", async () => {
        await expectWorkspaceCloseOnHover(page);
        await closeExplorerFilesFromContextMenu(page);
        await launchSingletonExplorerPanel(page, "Files");
        await expect(
          explorer.getByRole("button", { name: "Browse workspace files", exact: true }),
        ).toBeVisible();
        await expect(explorer.getByTestId("file-explorer-tree-scroll")).toBeVisible();
      });

      await test.step("standard bulk-close menus affect only Explorer tabs", async () => {
        await closeOtherExplorerTabs(page);
        await expect(explorer.getByTestId("workspace-tab-changes_tree")).toHaveCount(0);
        await expect(explorer.getByTestId("workspace-tab-files")).toBeVisible();
        await expectTabIds(mainTabRowInPane, mainTabIdsBefore);
        await launchSingletonExplorerPanel(page, "Changes");
        await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible();
      });

      await test.step("Cmd+T still belongs to the focused workspace pane", async () => {
        await pressNewTabShortcut(page);
        await expect(
          main.getByTestId("workspace-new-tab-panel").filter({ visible: true }),
        ).toBeVisible();
        await expect(explorer.getByTestId("workspace-new-tab-panel")).toHaveCount(0);
      });

      await test.step("moves agents into Explorer and keeps the shared Agent launcher available", async () => {
        const agent = await workspace.client.createAgent({
          provider: "mock",
          cwd: workspace.repoPath,
          workspaceId: workspace.workspaceId,
          title: "Dragged agent",
          modeId: "load-test",
          model: "ten-second-stream",
        });
        await expect(main.getByTestId(`workspace-tab-agent_${agent.id}`)).toBeVisible();
        await dragTabIntoExplorer(page, `agent_${agent.id}`);
        await expect(explorer.getByTestId(`workspace-tab-agent_${agent.id}`)).toBeVisible();
        await expect(main.getByTestId(`workspace-tab-agent_${agent.id}`)).toHaveCount(0);
        const menu = await openExplorerMenu(page);
        await expect(menu.getByRole("menuitem", { name: /^Agent/ })).toHaveCount(1);
        await page.keyboard.press("Escape");
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("tablet prototype keeps Explorer tabs when resizing down to a phone", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "tablet-explorer-" });
    try {
      await page.setViewportSize({ width: 951, height: 669 });
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await ensureExplorerSidebar(page);
      await expect(
        explorerSidebar(page).getByRole("button", { name: "Browse workspace files", exact: true }),
      ).toBeVisible();
      await openExplorerAgentDraft(page);
      await resizeToLayout(page, "compact");
      await revealPhoneExplorer(page);
      await expect(
        explorerSidebar(page).getByRole("button", { name: "New tab", exact: true }),
      ).toBeVisible();
    } finally {
      await workspace.cleanup();
    }
  });

  test("retains the Explorer host through appearance changes and folding", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-lifetime-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      const explorer = await ensureExplorerSidebar(page);
      await openFilesPanel(page);
      const host = await explorer.elementHandle();
      if (!host) throw new Error("Explorer must be mounted before changing appearance");
      await cycleWorkspaceTheme(page, explorer);
      expect(await host.evaluate((element) => element.isConnected)).toBe(true);
      await resizeToLayout(page, "compact");
      await ensureExplorerSidebar(page);
      expect(await host.evaluate((element) => element.isConnected)).toBe(true);
      await resizeToLayout(page, "wide");
      await expect(explorer).toBeVisible();
      expect(await host.evaluate((element) => element.isConnected)).toBe(true);
    } finally {
      await workspace.cleanup();
    }
  });

  test("reorders compact Explorer tabs with a pointer without changing selection", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-compact-drag-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await resizeToLayout(page, "compact");
      await openFilesPanel(page);
      await reorderCompactExplorerTabs(page);
      await expect(
        explorerSidebar(page).getByRole("button", { name: "Browse workspace files", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
    } finally {
      await workspace.cleanup();
    }
  });

  // Exercise appearance at its consumers while the real workspace navigator retains the panels.
  test("updates populated code and diff appearance without losing the editor instance or draft", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-populated-appearance-" });
    const source = Array.from(
      { length: 120 },
      (_, index) => `export const line${index} = "retained ${index}";`,
    ).join("\n");
    try {
      await writeFile(`${workspace.repoPath}/appearance.ts`, source);
      await page.addInitScript(() => {
        localStorage.setItem(
          "@paseo:app-settings",
          JSON.stringify({ codeFontSize: 13, theme: "light" }),
        );
        localStorage.setItem(
          "@paseo:changes-preferences",
          JSON.stringify({ inlineDiff: true, layout: "unified" }),
        );
      });
      await gotoWorkspace(page, workspace.workspaceId);
      await openFilesPanel(page);
      await openFileFromExplorer(page, "appearance.ts");
      const editor = visible(page, "file-source-editor");
      const text = editor.locator(".cm-content");
      await expect(text).toBeVisible();
      await text.fill(`${source}\n// unsaved local edit`);
      const instance = await editor.elementHandle();
      const scroller = editor.locator(".cm-scroller");
      await scroller.evaluate((node) => {
        node.scrollTop = 400;
      });
      const scrollBefore = await scroller.evaluate((node) => node.scrollTop);
      await explorerSidebar(page).getByTestId("workspace-tab-changes_tree").click();
      const diff = explorerSidebar(page).getByTestId("git-diff-canvas");
      await expect(diff).toBeVisible();
      await page.keyboard.press("Control+,");
      await openSettingsSection(page, "appearance");
      await page.getByLabel("Code font size", { exact: true }).fill("19");
      await page.getByLabel("Code font size", { exact: true }).press("Tab");
      await clickSettingsBackToWorkspace(page);
      await expect(text).toHaveCSS("font-size", "19px");
      expect(await instance!.evaluate((node) => node.isConnected)).toBe(true);
      await expect(text).toContainText("unsaved local edit");
      expect(await scroller.evaluate((node) => node.scrollTop)).toBe(scrollBefore);
      await expect(diff).toHaveCSS("font-size", "19px");
      await cycleWorkspaceTheme(page, explorerSidebar(page));
      expect(await instance!.evaluate((node) => node.isConnected)).toBe(true);
      await expect(text).toContainText("unsaved local edit");
      await dragTabIntoExplorer(page, "file_appearance.ts");
      await expect(explorerSidebar(page).getByTestId("file-source-editor")).toBeVisible();
      const explorerEditor = await explorerSidebar(page)
        .getByTestId("file-source-editor")
        .elementHandle();
      await text.fill(`${source}\n// retained Explorer edit`);
      await resizeToLayout(page, "compact");
      await ensureExplorerSidebar(page);
      await resizeToLayout(page, "wide");
      expect(await explorerEditor!.evaluate((node) => node.isConnected)).toBe(true);
      await expect(text).toContainText("retained Explorer edit");
    } finally {
      await workspace.cleanup();
    }
  });

  test("retains populated Explorer chat and terminal attachments through appearance, hide and fold", async ({
    page,
  }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "explorer-chat-appearance-",
      title: "Retained chat",
      initialPrompt: "Show the retention marker",
      featureValues: {
        mockAssistantResponse: "Explorer populated paragraph.\n\n```ts\nconst retained = 42;\n```",
      },
    });
    const gate = await getOrInstallDaemonWebSocketGate(page);
    try {
      await openAgentRoute(page, workspace);
      await ensureExplorerSidebar(page);
      await dragTabIntoExplorer(page, `agent_${workspace.agentId}`);
      const explorer = explorerSidebar(page);
      const paragraph = explorer.getByText("Explorer populated paragraph.", { exact: true });
      await expect(paragraph).toBeVisible();
      const composer = explorer.getByRole("textbox", { name: "Message agent..." });
      await composer.fill("Unsubmitted Explorer draft");
      const composerNode = await composer.elementHandle();
      await page.keyboard.press("Control+,");
      await openSettingsSection(page, "appearance");
      await page.getByLabel("Content font size", { exact: true }).fill("20");
      await page.getByLabel("Content font size", { exact: true }).press("Tab");
      await clickSettingsBackToWorkspace(page);
      await expect(paragraph).toHaveCSS("font-size", "20px");
      expect(await composerNode!.evaluate((node) => node.isConnected)).toBe(true);
      await expectComposerText(composer, "Unsubmitted Explorer draft");
      await cycleWorkspaceTheme(page, paragraph);
      await explorer.getByRole("button", { name: "New tab", exact: true }).click();
      await page
        .getByRole("menuitem", { name: /^Terminal/ })
        .first()
        .click();
      const terminal = explorer.getByTestId("terminal-surface");
      await expect(terminal).toBeVisible();
      await expect.poll(() => gate.getClientRequestCount("subscribe_terminal_request")).toBe(1);
      const terminalNode = await terminal.elementHandle();
      await page.getByTestId("workspace-explorer-toggle").first().click();
      await ensureExplorerSidebar(page);
      await resizeToLayout(page, "compact");
      await ensureExplorerSidebar(page);
      await resizeToLayout(page, "wide");
      // The theme-cycle shortcut yields to terminal focus; move focus to Explorer chrome first.
      await explorer.getByRole("button", { name: "New tab", exact: true }).focus();
      await cycleWorkspaceTheme(page, explorer);
      expect(await terminalNode!.evaluate((node) => node.isConnected)).toBe(true);
      expect(gate.getClientRequestCount("subscribe_terminal_request")).toBe(1);
      await explorer.getByTestId(`workspace-tab-agent_${workspace.agentId}`).click();
      expect(await composerNode!.evaluate((node) => node.isConnected)).toBe(true);
      await expectComposerText(composer, "Unsubmitted Explorer draft");
      await expect(paragraph).toHaveCSS("font-size", "20px");
    } finally {
      await workspace.cleanup();
    }
  });

  test("compact file sheets cover Explorer and return to its retained file list", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-sheet-layer-" });
    try {
      await writeFile(`${workspace.repoPath}/sheet-marker.txt`, "Explorer sheet marker\n");
      await gotoWorkspace(page, workspace.workspaceId);
      await resizeToLayout(page, "compact");
      const explorer = await ensureExplorerSidebar(page);
      await openFilesPanel(page);
      const host = await explorer.elementHandle();
      await openFileFromExplorer(page, "sheet-marker.txt");
      await expect(page.getByText("Explorer sheet marker", { exact: true })).toBeVisible();
      // A real click also proves the sheet draws above the retained Explorer overlay.
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.getByText("Explorer sheet marker", { exact: true })).toHaveCount(0);
      await expect(explorer.getByTestId("file-explorer-tree-scroll")).toBeVisible();
      expect(await host!.evaluate((node) => node.isConnected)).toBe(true);
    } finally {
      await workspace.cleanup();
    }
  });

  test("keeps the comment shortcut in the editor beside an Explorer agent", async ({ page }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "explorer-comment-shortcut-",
      title: "Chat beside the editor",
      model: "ten-second-stream",
    });
    try {
      await writeFile(`${workspace.cwd}/comment.cs`, "public class Example {}");
      await openAgentRoute(page, workspace);
      await expect(
        page.getByRole("button", { name: "Select model (Ten second stream)" }),
      ).toBeVisible();
      await ensureExplorerSidebar(page);
      await dragTabIntoExplorer(page, `agent_${workspace.agentId}`);
      await expect(
        explorerSidebar(page).getByRole("button", { name: "Select model (Ten second stream)" }),
      ).toBeVisible();
      await openFilesPanel(page);
      await openFileFromExplorer(page, "comment.cs");
      await explorerSidebar(page).getByTestId(`workspace-tab-agent_${workspace.agentId}`).click();
      await toggleCommentInMainEditor(page);
      await expect(page.getByPlaceholder(/Search (all )?models/)).toBeHidden();
    } finally {
      await workspace.cleanup();
    }
  });

  test("loads Files and file filter automatically once the host connects after launch or disconnect", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const workspace = await withWorkspace();
    await writeFile(path.join(workspace.repoPath, "startup-repro.txt"), "hello\n", "utf8");

    await test.step("open Files on the workspace before reloading", async () => {
      await workspace.navigateTo();
      const explorer = await ensureExplorerSidebar(page);
      await openFilesPanel(page);
      await expect(
        explorer
          .getByTestId("file-explorer-tree-scroll")
          .getByText("startup-repro.txt", { exact: true }),
      ).toBeVisible();
      await waitForWorkspaceInReplicaCache(page, workspace.workspaceId);
    });

    await test.step("reload while the host is unreachable and recover automatically on connect", async () => {
      await gate.drop();
      await page.reload();
      await gate.waitForBlockedConnection();

      const explorer = explorerSidebar(page);
      await expect(explorer).toBeVisible();

      await restoreHostConnection(gate);

      await expect(
        explorer
          .getByTestId("file-explorer-tree-scroll")
          .getByText("startup-repro.txt", { exact: true }),
      ).toBeVisible();
      await expect(explorer.getByText("Host is not connected", { exact: true })).toHaveCount(0);
    });

    await test.step("filter Files while disconnected and recover automatically on reconnect", async () => {
      const explorer = explorerSidebar(page);
      await gate.drop();
      await gate.waitForBlockedConnection();

      await explorer.getByPlaceholder("Search files").fill("startup-repro");

      await restoreHostConnection(gate);

      await expect(
        explorer.getByTestId("file-filter-results").getByText("startup-repro.txt", { exact: true }),
      ).toBeVisible();
      await expect(explorer.getByText("Host is not connected", { exact: true })).toHaveCount(0);
    });
  });

  test("Explorer opens and closes workspace panel tabs independently without inheriting agent context", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-plugin-menu-" });
    try {
      await withInstalledDirectoryPlugins(
        [
          panelPluginDefinition("explorer-review", "Review"),
          panelPluginDefinition("explorer-other", "Other review"),
        ],
        () => runExplorerPanelPluginJourney(page, workspace),
      );
    } finally {
      await workspace.cleanup();
    }
  });
});

interface SwitchWorkspace {
  row: Locator;
  /** Its whole screen at rest: its own chat in its own layout. */
  screen: WorkspaceFrame;
}

/** Holds the open Explorer's left edge and moves it by `distance` pixels; negative widens it. */
async function dragExplorerEdge(page: Page, distance: number): Promise<void> {
  const handle = visible(page, "workspace-explorer-sidebar-resize-handle");
  await handle.hover();
  const box = await handle.boundingBox();
  if (!box) throw new Error("The Explorer resize handle is not on screen");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + distance, y, { steps: 5 });
}

async function resizeExplorer(page: Page, distance: number): Promise<void> {
  await dragExplorerEdge(page, distance);
  await page.mouse.up();
}

/** Presses the on-screen workspace's Explorer toggle. */
async function openExplorer(page: Page): Promise<void> {
  const toggle = visible(page, "workspace-explorer-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

/** Opens a workspace from the sidebar, arranges it, and reads what it looks like at rest. */
async function arrangeWorkspace(
  page: Page,
  input: { id: string; title: string; serverId?: string },
  arrange: () => Promise<void>,
): Promise<SwitchWorkspace> {
  const row = page.getByTestId(workspaceRowTestId(input.id, input.serverId));
  await row.click();
  await expect(visible(page, "workspace-header-title")).toHaveText(input.title);
  await expect(
    page.getByRole("button", { name: "Commit", exact: true }).filter({ visible: true }).first(),
  ).toBeVisible();
  await arrange();
  const screen = await readWorkspaceFrame(page);
  expect(screen.coveredByToggle).toEqual([]);
  return { row, screen };
}

/** Every distinct workspace screen shown while `navigate` runs, until `to` is on screen. */
async function screensWhile(
  page: Page,
  to: SwitchWorkspace,
  navigate: () => Promise<void>,
): Promise<WorkspaceFrame[]> {
  const recording = await recordWorkspaceFrames(page);
  await navigate();
  await expect(visible(page, `workspace-deck-entry-${to.screen.workspace}`)).toBeVisible();
  return recording.stop();
}

test("switching workspaces changes the chat and the Explorer in the same frame", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const secondHost = await startIsolatedHostDaemon("switch-frames-second-host");
  const seeded: SeededWorkspace[] = [];
  // Uncommitted changes put Commit in the header, beside the Explorer toggle.
  const seed = async (title: string, port?: number) => {
    const workspace = await seedWorkspace({ repoPrefix: "switch-frames-", title, port });
    seeded.push(workspace);
    await writeFile(path.join(workspace.repoPath, "change.txt"), "uncommitted\n");
    return { id: workspace.workspaceId, title };
  };

  try {
    const narrowSeed = await seed("Explorer open");
    const closedSeed = await seed("Explorer closed");
    const wideSeed = await seed("Explorer wide");
    const remoteSeed = await seed("Explorer on second host", secondHost.port);
    await installLocalDesktopHost(page, seeded[0].repoPath, { platform: "darwin" });
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoWorkspace(page, narrowSeed.id);
    await addConnectedHostAndReload(page, {
      serverId: secondHost.serverId,
      label: "Second host",
      port: secondHost.port,
    });

    const narrow = await arrangeWorkspace(page, narrowSeed, () => openExplorer(page));
    const closed = await arrangeWorkspace(page, closedSeed, async () => {});
    const remote = await arrangeWorkspace(
      page,
      { ...remoteSeed, serverId: secondHost.serverId },
      async () => {
        await openExplorer(page);
        await resizeExplorer(page, -60);
      },
    );
    const wide = await arrangeWorkspace(page, wideSeed, async () => {
      await openExplorer(page);
      await resizeExplorer(page, -120);
    });
    const explorerWidths = [closed, narrow, remote, wide].map(
      (workspace) => workspace.screen.explorerWidth,
    );
    expect(explorerWidths[0]).toBe(0);
    expect(new Set(explorerWidths).size).toBe(4);

    await test.step("between open, closed and differently sized Explorers", async () => {
      expect(await screensWhile(page, closed, () => closed.row.click())).toEqual([
        wide.screen,
        closed.screen,
      ]);
      expect(await screensWhile(page, narrow, () => narrow.row.click())).toEqual([
        closed.screen,
        narrow.screen,
      ]);
      expect(await screensWhile(page, wide, () => wide.row.click())).toEqual([
        narrow.screen,
        wide.screen,
      ]);
    });

    await test.step("between hosts", async () => {
      expect(await screensWhile(page, remote, () => remote.row.click())).toEqual([
        wide.screen,
        remote.screen,
      ]);
      expect(await screensWhile(page, closed, () => closed.row.click())).toEqual([
        remote.screen,
        closed.screen,
      ]);
    });

    await test.step("when a second press follows before the first has landed", async () => {
      const whole = [closed, narrow, wide].map((workspace) => workspace.screen);
      const onward = await screensWhile(page, wide, async () => {
        await narrow.row.click();
        await wide.row.click();
      });
      expect(whole).toEqual(expect.arrayContaining(onward));
      expect(onward.at(-1)).toEqual(wide.screen);

      const back = await screensWhile(page, wide, async () => {
        await closed.row.click();
        await wide.row.click();
      });
      expect(whole).toEqual(expect.arrayContaining(back));
      expect(back.at(-1)).toEqual(wide.screen);
    });

    await test.step("while the Explorer's edge is held", async () => {
      await dragExplorerEdge(page, 80);
      const dragged = await readWorkspaceFrame(page);
      expect(dragged.explorerWidth).toBeLessThan(wide.screen.explorerWidth);
      expect(await screensWhile(page, narrow, () => narrow.row.press("Enter"))).toEqual([
        dragged,
        narrow.screen,
      ]);
      await page.mouse.move(900, 450);
      await page.mouse.up();
      expect(await readWorkspaceFrame(page)).toEqual(narrow.screen);
      expect(await screensWhile(page, wide, () => wide.row.click())).toEqual([
        narrow.screen,
        wide.screen,
      ]);
    });

    await test.step("back from Settings and from New workspace", async () => {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await expect(page.getByTestId("settings-sidebar")).toBeVisible();
      expect(await screensWhile(page, wide, () => clickSettingsBackToWorkspace(page))).toEqual([
        wide.screen,
      ]);

      await openGlobalNewWorkspaceComposer(page);
      expect(await screensWhile(page, closed, () => closed.row.click())).toEqual([closed.screen]);
      await openGlobalNewWorkspaceComposer(page);
      expect(await screensWhile(page, wide, () => wide.row.click())).toEqual([wide.screen]);
    });

    await test.step("in focus mode", async () => {
      await page.keyboard.press("Meta+Shift+F");
      await expect(page.getByRole("button", { name: "Exit focus mode" })).toBeVisible();
      const focused = await readWorkspaceFrame(page);
      expect(focused.explorerWidth).toBe(0);
      expect(focused.chatWidth).toBeGreaterThan(closed.screen.chatWidth);
      const screens = await screensWhile(page, closed, () => page.keyboard.press("Control+Tab"));
      expect(screens).toEqual([focused, { ...focused, workspace: closed.screen.workspace }]);
    });
  } finally {
    await Promise.all(seeded.map((workspace) => workspace.cleanup()));
    await secondHost.close();
  }
});

// Reported on 0.5.0-beta.1 desktop: after upgrading, the old docked explorer
// sidebar and the new explorer pane were both visible, and on Windows the
// sidebar had no close button because the window controls own that corner.
// The explorer is now one surface per layout, so a persisted `desktop.fileExplorerOpen`
// flag must not resurrect it.
test.describe("explorer surface after upgrading from the docked sidebar", () => {
  test("a persisted fileExplorerOpen flag no longer renders a second explorer", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-surface-upgrade-" });

    try {
      await seedRetiredSidebarState(page);
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);

      await test.step("the retired flag does not reveal Explorer", async () => {
        await expect(explorerSidebar(page)).toHaveCount(0);
        const toggle = visible(page, "workspace-explorer-toggle").first();
        await toggle.click();
        await expect(explorerSidebar(page)).toHaveCount(1, { timeout: 15_000 });
        await expect(explorerSidebar(page).getByTestId("workspace-tab-files")).toBeVisible();
        await expect(explorerSidebar(page).getByTestId("workspace-tab-changes_tree")).toBeVisible();

        await toggle.click();
        await expect(explorerSidebar(page)).toHaveCount(0, { timeout: 15_000 });
      });

      await test.step("the retired keys are migrated out of storage", async () => {
        const persisted = await readPersistedPanelState(page);
        expect(persisted).not.toBeNull();
        expect(persisted).not.toContain("fileExplorerOpen");
        expect(persisted).not.toContain("explorerWidth");
        // Everything else the user had must survive the migration.
        expect(persisted).toContain('"sidebarWidth":340');
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("toggle-both-sidebars closes and restores the agent list and the explorer", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-surface-both-" });
    const modifier = process.platform === "darwin" ? "Meta" : "Control";

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);

      const agentList = visible(page, "sidebar-search");
      const toggle = visible(page, "workspace-explorer-toggle").first();

      await test.step("open the explorer so both sides are showing", async () => {
        await toggle.click();
        await expect(explorerSidebar(page)).toHaveCount(1, { timeout: 15_000 });
        await expect(explorerSidebar(page).getByTestId("workspace-tab-files")).toBeVisible();
        await expect(agentList).toHaveCount(1);
      });

      await test.step("the shortcut collapses both", async () => {
        await page.keyboard.press(`${modifier}+.`);
        await expect(explorerSidebar(page)).toHaveCount(0, { timeout: 15_000 });
        await expect(agentList).toHaveCount(0);
      });

      await test.step("the shortcut restores both", async () => {
        await page.keyboard.press(`${modifier}+.`);
        await expect(agentList).toHaveCount(1, { timeout: 15_000 });
        await expect(explorerSidebar(page)).toHaveCount(1, { timeout: 15_000 });
        await expect(explorerSidebar(page).getByTestId("workspace-tab-files")).toBeVisible();
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

// Locks two behaviours that used to break together on web/desktop:
// 1) with the explorer pane focused, a newly appearing agent must auto-open into the
//    MAIN pane in the background — the explorer pane is a background surface and must
//    never swallow entity tabs or lose the user's focus, and
// 2) splitting a tab out of a pane leaves a New tab behind, and the app must stay
//    interactive in the [agent | New | explorer] state.
test.describe("explorer pane tab placement", () => {
  // These drag and tab-menu journeys need full rails beside the docked Explorer.
  test.use({ viewport: { width: 1900, height: 900 } });

  test("agents open in the main pane and New-tab splits keep the app usable", async ({
    page,
    withWorkspace,
    e2eWorkerClient,
  }) => {
    const workspace = await withWorkspace({ prefix: "explorer-pane-placement-" });
    let agentId = "";

    await test.step("choose Agent from the empty workspace launcher", async () => {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await openAgentDraftFromLauncher(page);
      await expect(draftTabChip(page).first()).toBeVisible({ timeout: 30_000 });
    });

    await test.step("select Changes in Explorer", async () => {
      await selectExplorerChanges(page);
    });

    await test.step("an agent appearing now opens in the main pane, not the explorer pane", async () => {
      const agent = await e2eWorkerClient.createAgent({
        provider: "mock",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Explorer Placement Agent",
        modeId: "load-test",
        model: "ten-second-stream",
        // Keep the agent streaming through the drag so pane contents are live,
        // matching the reporter's "spinners were still going" environment.
        initialPrompt: "stream please",
      });
      agentId = agent.id;
      await expect(agentTabChip(page, agentId).first()).toBeVisible({ timeout: 30_000 });

      await expect(
        mainTabRow(page).first().getByTestId(`workspace-tab-agent_${agentId}`),
      ).toBeVisible();
      await expect(
        explorerTabRow(page).first().getByTestId(`workspace-tab-agent_${agentId}`),
      ).toHaveCount(0);
      // The background open must not change the selected Explorer view.
      await expect(visible(page, "changes-tree-panel").first()).toBeVisible();
    });

    await test.step("close the draft; the agent is the main pane's only tab", async () => {
      await closeSeededDraftInMainPane(page);
      await expectTabIds(mainTabRow(page).first(), [`workspace-tab-agent_${agentId}`]);
    });

    await test.step("split the agent out of the main pane, leaving it empty", async () => {
      const chip = agentTabChip(page, agentId).first();
      const mainBox = await paneDropBoxContainingChip(page, chip);
      // Land inside the left 15% edge band of the main pane content.
      await dragChipTo(page, chip, {
        x: mainBox.x + mainBox.width * 0.06,
        y: mainBox.y + mainBox.height * 0.6,
      });
      // The split must have taken: agent pane + New main. Explorer keeps its own rail.
      await expect(mainTabRow(page)).toHaveCount(2, { timeout: 10_000 });
      await expect(explorerTabRow(page)).toHaveCount(1);
      await expect(page.getByTestId("workspace-new-tab-panel")).toBeVisible();
    });

    await test.step("app must stay interactive after the split", async () => {
      const pong = await page.evaluate("1 + 1");
      expect(pong).toBe(2);

      const chip = agentTabChip(page, agentId).first();
      await chip.click({ position: { x: 12, y: 13 }, timeout: 5_000 });
      await expect(chip).toHaveAttribute("aria-selected", "true", { timeout: 5_000 });

      // Click above the vertically centred launcher so it focuses the pane without opening a tab.
      const emptyPane = newTabPaneChild(page);
      await emptyPane.click({ position: { x: 40, y: 120 }, timeout: 5_000 });

      const target = await emptyPaneDropBox(page);
      await dragChipTo(page, chip, {
        x: target.x + target.width / 2,
        y: target.y + target.height / 2,
      });

      await expect(page.getByTestId("workspace-new-tab-panel")).toHaveCount(0, {
        timeout: 10_000,
      });
      await agentTabChip(page, agentId)
        .first()
        .click({ position: { x: 12, y: 13 } });

      await visible(page, "workspace-explorer-toggle").first().click({ timeout: 5_000 });
    });
  });

  // Explorer cannot replace the ordinary workspace canvas, including on restore.
  test("closing the last split-born tab with hidden Explorer keeps a usable workspace", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "last-pane-hidden-explorer-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await openAgentDraftFromLauncher(page);
    await closeOnlyDraft(page);
    await expectNewLauncher(page);
    await openAgentDraftFromLauncher(page);
    await moveOnlyDraftIntoRightSplit(page);
    await closeOnlyDraft(page);
    await expectNewLauncher(page);
    await page.reload();
    await expectNewLauncher(page);
  });

  test("visible Explorer does not replace the last ordinary workspace pane", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "last-pane-visible-explorer-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await page.getByRole("button", { name: "Open Explorer sidebar", exact: true }).click();
    await openAgentDraftFromLauncher(page);
    await moveOnlyDraftIntoRightSplit(page);
    await closeOnlyDraft(page);
    await expectNewLauncher(page);
    await page.reload();
    await expectNewLauncher(page);
  });

  test("reloading a saved hidden generated Explorer recovers a usable workspace", async ({
    page,
    withWorkspace,
  }) => {
    // Opening the saved Explorer renders 2,250 tabs.
    test.slow();
    const otherWorkspace = await withWorkspace({ prefix: "uncorrupted-explorer-" });
    await gotoWorkspace(page, otherWorkspace.workspaceId);
    await openAgentDraftFromLauncher(page);

    const workspace = await withWorkspace({ prefix: "saved-hidden-explorer-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await expectNewLauncher(page);
    await seedCorruptedWorkspaceLayout(page, workspace.workspaceId);
    await page.reload();
    await expectNewLauncher(page);
    // Building every saved tab for a closed Explorer froze the reload for seconds.
    const savedDraftTabs = savedExplorerDraftTabs(page);
    await expect(savedDraftTabs).toHaveCount(0);
    // Arriving from a workspace with its Explorer open must not build them either.
    await openWorkspaceFromSidebar(page, otherWorkspace.workspaceId);
    await visible(page, "workspace-explorer-toggle").first().click();
    await expect(explorerSidebar(page)).toBeVisible();
    await openWorkspaceFromSidebar(page, workspace.workspaceId);
    await expectNewLauncher(page);
    await expect(savedDraftTabs).toHaveCount(0);
    // Deferred, not lost: every saved tab is there once the Explorer is opened.
    await visible(page, "workspace-explorer-toggle").first().click();
    await expect(savedDraftTabs).toHaveCount(2250);
    await gotoWorkspace(page, otherWorkspace.workspaceId);
    await expect(draftTabChip(page)).toHaveCount(1);
  });

  test("dragging a file tab into a split returns the previous pane to the tab you came from", async ({
    page,
    withWorkspace,
    e2eWorkerClient,
  }) => {
    const workspace = await withWorkspace({ prefix: "split-prev-tab-focus-" });
    writeFileSync(path.join(workspace.repoPath, "notes.md"), "# Notes\nhello\n");

    const agentA = await e2eWorkerClient.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Agent A",
    });
    const agentB = await e2eWorkerClient.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Agent B",
    });

    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);

    const mainPane = page.getByTestId("workspace-pane-main");
    await expect(mainPane.getByTestId(`workspace-tab-agent_${agentA.id}`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(mainPane.getByTestId(`workspace-tab-agent_${agentB.id}`)).toBeVisible({
      timeout: 30_000,
    });

    const initialTabs = await readTabIds(mainPane.getByTestId("workspace-tabs-row"));
    const firstTab = mainPane.getByTestId(initialTabs[0]!);
    const secondTab = mainPane.getByTestId(initialTabs[1]!);

    // Open FILE while on B so B is the birth parent, then navigate A -> FILE before splitting.
    await secondTab.click({ position: { x: 12, y: 13 } });
    await expect(secondTab).toHaveAttribute("aria-selected", "true");

    await openFilesPanel(page);
    await page
      .getByTestId("file-explorer-tree-scroll")
      .getByText("notes.md", { exact: true })
      .click();

    const fileTab = mainPane
      .locator('[data-testid^="workspace-tab-file_"]:not([data-testid^="workspace-tab-context-"])')
      .first();
    await expect(fileTab).toBeVisible({ timeout: 15_000 });

    await firstTab.click({ position: { x: 12, y: 13 } });
    await expect(firstTab).toHaveAttribute("aria-selected", "true");
    await fileTab.click({ position: { x: 12, y: 13 } });
    await expect(fileTab).toHaveAttribute("aria-selected", "true");

    const mainBox = await mainPane.boundingBox();
    if (!mainBox) throw new Error("mainPane has no bounding box");
    await dragChipTo(page, fileTab, {
      x: mainBox.x + mainBox.width * 0.92,
      y: mainBox.y + mainBox.height * 0.5,
    });

    await expect(
      page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true }),
    ).toHaveCount(2, { timeout: 10_000 });
    await expect(firstTab).toHaveAttribute("aria-selected", "true");
    await expect(secondTab).toHaveAttribute("aria-selected", "false");

    await test.step("reorders tabs within the main tab strip without changing selection", async () => {
      const firstBox = await firstTab.boundingBox();
      if (!firstBox) throw new Error("firstTab has no bounding box");
      await dragChipTo(page, secondTab, {
        x: firstBox.x + 4,
        y: firstBox.y + firstBox.height / 2,
      });
      await expectTabIds(mainPane.getByTestId("workspace-tabs-row"), [
        initialTabs[1]!,
        initialTabs[0]!,
      ]);
      await expect(firstTab).toHaveAttribute("aria-selected", "true");
    });

    await test.step("Escape mid-drag cancels without splitting or switching selection", async () => {
      const chipBox = await secondTab.boundingBox();
      const paneBox = await mainPane.boundingBox();
      if (!chipBox || !paneBox) throw new Error("Expected secondTab and mainPane bounding boxes");

      await page.mouse.move(chipBox.x + chipBox.width / 2, chipBox.y + chipBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(chipBox.x + chipBox.width / 2 + 12, chipBox.y + chipBox.height / 2 + 4);
      await page.mouse.move(paneBox.x + paneBox.width * 0.92, paneBox.y + paneBox.height * 0.5, {
        steps: 15,
      });
      await expect(page.getByTestId("split-drop-preview")).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(page.getByTestId("split-drop-preview")).toHaveCount(0);
      await page.mouse.up();

      await expect(
        page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true }),
      ).toHaveCount(2);
      await expectTabIds(mainPane.getByTestId("workspace-tabs-row"), [
        initialTabs[1]!,
        initialTabs[0]!,
      ]);
      await expect(firstTab).toHaveAttribute("aria-selected", "true");
    });

    await test.step("moves the split file tab back into the main tab strip at slot 0", async () => {
      const splitFileTab = page
        .locator(
          '[data-testid^="workspace-tab-file_"]:not([data-testid^="workspace-tab-context-"])',
        )
        .filter({ visible: true })
        .first();
      const fileTabId = await splitFileTab.getAttribute("data-testid");
      expect(fileTabId).not.toBeNull();

      const leadingBox = await secondTab.boundingBox();
      if (!leadingBox) throw new Error("secondTab has no bounding box");
      await dragChipTo(page, splitFileTab, {
        x: leadingBox.x + 4,
        y: leadingBox.y + leadingBox.height / 2,
      });

      await expect(
        page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true }),
      ).toHaveCount(1, { timeout: 10_000 });
      await expectTabIds(mainPane.getByTestId("workspace-tabs-row"), [
        fileTabId,
        initialTabs[1]!,
        initialTabs[0]!,
      ]);
      await expect(mainPane.getByTestId(fileTabId!)).toHaveAttribute("aria-selected", "true");
    });
  });
});
