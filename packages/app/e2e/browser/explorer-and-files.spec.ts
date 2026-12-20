import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { commandCenterSection, openCommandCenter } from "../support/helpers/command-center";
import { expectComposerText } from "../support/helpers/composer";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  getOrInstallDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import {
  collapseFolder,
  downloadFileFromExplorer,
  downloadFileFromPreview,
  expandFolder,
  expectExplorerEntryHidden,
  expectExplorerEntryVisible,
  expectFileTabOpen,
  fileExplorerEntry,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";
import { gotoWorkspace, pressNewTabShortcut } from "../support/helpers/launcher";
import {
  buildAgentRoute,
  openAgentRoute,
  seedMockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";
import { waitForWorkspaceInReplicaCache } from "../support/helpers/replica-cache-storage";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { clickSettingsBackToWorkspace, openSettingsSection } from "../support/helpers/settings";
import type { WithWorkspace } from "../support/helpers/with-workspace";
import { seedCorruptedWorkspaceLayout } from "../support/helpers/workspace-layout";
import {
  dragChipTo,
  dragTabIntoExplorer,
  ensureExplorerSidebar,
  openChangesPanel,
  openChangesTreePanel,
  openFilesPanel,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

const APP_SETTINGS_KEY = "@paseo:app-settings";
const LAYOUT_VIEWPORTS = {
  compact: { width: 390, height: 844 },
  wide: { width: 1280, height: 900 },
} as const;

const RED_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
  "base64",
);
const BLUE_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const BLOCKED_PREVIEW_URL = "https://html-preview.invalid/leak";

function visible(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true });
}

function explorerSidebar(page: Page): Locator {
  return visible(page, "workspace-explorer-sidebar");
}

function visibleEditor(page: Page): Locator {
  return page.getByTestId("file-source-editor").filter({ visible: true }).locator(".cm-content");
}

function visibleFilePane(page: Page): Locator {
  return page.getByTestId("workspace-file-pane").filter({ visible: true });
}

function fileCallout(page: Page): Locator {
  return visibleFilePane(page).getByRole("alert");
}

async function resizeToLayout(page: Page, layout: keyof typeof LAYOUT_VIEWPORTS): Promise<void> {
  await page.setViewportSize(LAYOUT_VIEWPORTS[layout]);
  await expect(page.getByTestId(`${layout}-shell`)).toBeVisible();
}

async function readAppThemeSetting(page: Page): Promise<unknown> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { theme?: unknown }).theme : undefined;
  }, APP_SETTINGS_KEY);
}

async function cycleThemeAndWaitForChange(page: Page): Promise<void> {
  const before = await readAppThemeSetting(page);
  await page.keyboard.press("Control+Alt+t");
  await expect.poll(() => readAppThemeSetting(page)).not.toBe(before);
}

function readPaneTabIds(pane: Locator): Promise<Array<string | null>> {
  return pane
    .locator('[data-testid^="workspace-tab-"]:not([data-testid^="workspace-tab-context-"])')
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
}

async function restoreHostConnection(gate: DaemonWebSocketGate): Promise<void> {
  gate.holdNextServerMessage("status");
  gate.restore();
  await gate.waitForHeldServerMessage("status");
  gate.releaseHeldServerMessage("status");
}

async function expectElementConnected(handle: {
  evaluate<R>(fn: (el: Element) => R): Promise<R>;
}): Promise<void> {
  expect(await handle.evaluate((el) => el.isConnected)).toBe(true);
}

async function expectLineCountBelow(page: Page, limit: number): Promise<void> {
  await expect.poll(() => page.locator(".cm-line").count()).toBeLessThan(limit);
}

async function expectFileTextOnDisk(filePath: string, expected: string): Promise<void> {
  await expect.poll(() => readFile(filePath, "utf8")).toBe(expected);
}

// ---------------------------------------------------------------------------
// Explorer sidebar, upgrade migration, plugin panels, and host reconnect
// ---------------------------------------------------------------------------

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

async function verifyRetiredSidebarFlagMigrated(page: Page): Promise<void> {
  await expect(explorerSidebar(page)).toHaveCount(0);
  const toggle = visible(page, "workspace-explorer-toggle").first();
  await toggle.click();
  await expect(explorerSidebar(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(explorerSidebar(page).getByTestId("workspace-tab-files")).toBeVisible();
  await expect(explorerSidebar(page).getByTestId("workspace-tab-changes_tree")).toBeVisible();

  await toggle.click();
  await expect(explorerSidebar(page)).toHaveCount(0, { timeout: 15_000 });

  const persisted = await page.evaluate(() => localStorage.getItem("panel-state"));
  expect(persisted).not.toBeNull();
  expect(persisted).not.toContain("fileExplorerOpen");
  expect(persisted).not.toContain("explorerWidth");
  expect(persisted).toContain('"sidebarWidth":340');
}

async function verifyModDotTogglesBothSidebars(page: Page, modifier: string): Promise<void> {
  const agentList = visible(page, "sidebar-search");
  const toggle = visible(page, "workspace-explorer-toggle").first();
  await toggle.click();
  await expect(explorerSidebar(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(agentList).toHaveCount(1);

  await page.keyboard.press(`${modifier}+.`);
  await expect(explorerSidebar(page)).toHaveCount(0, { timeout: 15_000 });
  await expect(agentList).toHaveCount(0);

  await page.keyboard.press(`${modifier}+.`);
  await expect(agentList).toHaveCount(1, { timeout: 15_000 });
  await expect(explorerSidebar(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(explorerSidebar(page).getByTestId("workspace-tab-files")).toBeVisible();
}

async function launchExplorerPanel(page: Page, name: string): Promise<void> {
  const explorer = explorerSidebar(page);
  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: new RegExp(`^${name}`) }).click();
  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: new RegExp(`^${name}`) })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

async function verifyExplorerDefaultsAndToggle(page: Page, mainTabsBefore: number): Promise<void> {
  const main = page.getByTestId("workspace-pane-main");
  const explorer = await ensureExplorerSidebar(page);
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
  await expect(main.locator('[data-testid^="workspace-tab-"]')).toHaveCount(mainTabsBefore);
  await ensureExplorerSidebar(page);
}

async function verifyExplorerPlusMenuExclusions(page: Page): Promise<void> {
  const explorer = explorerSidebar(page);
  const main = page.getByTestId("workspace-pane-main");
  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Agent/ })).toHaveCount(1);
  await expect(menu.getByRole("menuitem", { name: /^Files/ })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: /^Changes/ })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: /^Terminal/ })).toBeVisible();
  const entries = await menu.getByRole("menuitem").allTextContents();
  expect(entries.findIndex((entry) => entry.startsWith("Terminal"))).toBeLessThan(
    entries.findIndex((entry) => entry.startsWith("Diff")),
  );
  await page.keyboard.press("Escape");

  await main.getByTestId("workspace-new-tab-button").click();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Agent/ })).toBeVisible();
  await expect(menu.getByText("Terminal profiles", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
}

async function verifyExplorerTabContextCloseAndBulkClose(page: Page): Promise<void> {
  const explorer = explorerSidebar(page);
  const main = page.getByTestId("workspace-pane-main");
  const files = explorer.getByRole("button", { name: "Browse workspace files", exact: true });
  await files.hover();
  await expect(explorer.getByTestId("workspace-files-close")).toHaveCount(0);
  await explorer.getByTestId("workspace-tab-changes_tree").hover();
  await expect(explorer.getByTestId("workspace-working-diff-close-changes_tree")).toHaveCount(0);
  await files.click({ button: "right", position: { x: 12, y: 13 } });
  await page.getByRole("menuitem", { name: "Close", exact: true }).click();
  await expect(files).toHaveCount(0);

  await launchExplorerPanel(page, "Files");
  await expect(files).toBeVisible();
  await expect(explorer.getByTestId("file-explorer-tree-scroll")).toBeVisible();

  const mainTabButtonsBefore = await main
    .getByTestId("workspace-tabs-row")
    .getByRole("button")
    .count();
  await files.click({ button: "right", position: { x: 12, y: 13 } });
  const confirmation = page.waitForEvent("dialog").then((dialog) => {
    expect(dialog.message()).toContain("close 1 tab");
    return dialog.accept();
  });
  await page.getByRole("menuitem", { name: "Close other tabs", exact: true }).click();
  await confirmation;

  await expect(explorer.getByTestId("workspace-tab-changes_tree")).toHaveCount(0);
  await expect(explorer.getByTestId("workspace-tab-files")).toBeVisible();
  await expect(main.getByTestId("workspace-tabs-row").getByRole("button")).toHaveCount(
    mainTabButtonsBefore,
  );
  await launchExplorerPanel(page, "Changes");
  await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible();
}

async function verifyModTAndAgentDragIntoExplorer(
  page: Page,
  workspace: SeededWorkspace,
): Promise<void> {
  const explorer = explorerSidebar(page);
  const main = page.getByTestId("workspace-pane-main");
  await pressNewTabShortcut(page);
  await expect(main.getByTestId("workspace-new-tab-panel").filter({ visible: true })).toBeVisible();
  await expect(explorer.getByTestId("workspace-new-tab-panel")).toHaveCount(0);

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

  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
  await expect(menu.getByRole("menuitem", { name: /^Agent/ })).toHaveCount(1);
  await page.keyboard.press("Escape");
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
    .poll(() =>
      explorer
        .getByTestId("workspace-tabs-row")
        .locator('[data-testid^="workspace-tab-"]')
        .evaluateAll((elements) => elements.map((el) => el.getAttribute("data-testid"))),
    )
    .toEqual(["workspace-tab-changes_tree", "workspace-tab-files"]);
}

async function verifyTabletDraftSurvivesCompactResize(
  page: Page,
  workspaceId: string,
): Promise<void> {
  await page.setViewportSize({ width: 951, height: 669 });
  await gotoWorkspace(page, workspaceId);
  await waitForWorkspaceTabsVisible(page);
  await ensureExplorerSidebar(page);
  await expect(
    explorerSidebar(page).getByRole("button", { name: "Browse workspace files", exact: true }),
  ).toBeVisible();

  await explorerSidebar(page).getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Agent/ }).click();
  await expect(explorerSidebar(page).getByRole("textbox").first()).toBeVisible();

  await resizeToLayout(page, "compact");
  await page.getByRole("button", { name: "Open Explorer sidebar", exact: true }).click();
  await expect(explorerSidebar(page)).toBeVisible();
  await expect(
    explorerSidebar(page).getByRole("button", { name: "Close Explorer sidebar", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await expect(
    explorerSidebar(page).getByRole("button", { name: "New tab", exact: true }),
  ).toBeVisible();
}

async function verifyExplorerHostRetainedAcrossFoldAndSheet(page: Page): Promise<void> {
  await resizeToLayout(page, "wide");
  const explorer = await ensureExplorerSidebar(page);
  await openFilesPanel(page);
  const host = await explorer.elementHandle();
  if (!host) throw new Error("Explorer must be mounted before changing appearance");

  await cycleThemeAndWaitForChange(page);
  await expectElementConnected(host);

  await resizeToLayout(page, "compact");
  await ensureExplorerSidebar(page);
  await expectElementConnected(host);

  await reorderCompactExplorerTabs(page);
  await expect(
    explorerSidebar(page).getByRole("button", { name: "Browse workspace files", exact: true }),
  ).toHaveAttribute("aria-selected", "true");

  await openFileFromExplorer(page, "sheet-marker.txt");
  await expect(page.getByText("Explorer sheet marker", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByText("Explorer sheet marker", { exact: true })).toHaveCount(0);
  await expect(explorer.getByTestId("file-explorer-tree-scroll")).toBeVisible();
  await expectElementConnected(host);

  await resizeToLayout(page, "wide");
  await expect(explorer).toBeVisible();
  await expectElementConnected(host);
}

async function writeExplorerPanelPlugin(id: string, title: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-explorer-menu-"));
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: pluginRequirements }),
  );
  await writeFile(
    path.join(directory, "index.client.tsx"),
    `
import React from "react";
import { Text } from "react-native";
export default function contribute(client) {
  client.addWorkspacePanel({ id: "review", title: ${JSON.stringify(title)}, icon: "Blocks", context: "workspace", locations: ["workspace", "explorer"], Component: ({ workspaceId }) => <Text>{${JSON.stringify(title)} + " workspace " + workspaceId}</Text> });
  client.addWorkspacePanel({ id: "summary", title: ${JSON.stringify(`${title} summary`)}, icon: "Blocks", context: "workspace", locations: ["explorer"], Component: () => <Text>Summary content</Text> });
  client.addWorkspacePanel({ id: "main", title: ${JSON.stringify(`${title} main only`)}, icon: "Blocks", context: "workspace", Component: () => null });
  client.addWorkspacePanel({ id: "agent", title: ${JSON.stringify(`${title} agent`)}, icon: "Blocks", context: "agent", locations: ["explorer"], Component: () => null });
  return () => {};
}`,
  );
  return directory;
}

async function openExplorerPlusMenu(page: Page): Promise<Locator> {
  const explorer = await ensureExplorerSidebar(page);
  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
  await expect(menu).toBeVisible();
  return menu;
}

async function launchExplorerPluginView(page: Page, name: string | RegExp): Promise<void> {
  const menu = await openExplorerPlusMenu(page);
  await menu.getByRole("menuitem", { name, exact: true }).click();
  await expect(menu).not.toBeVisible();
}

async function verifyExplorerPluginLauncherAndTabs(
  page: Page,
  workspace: SeededWorkspace,
): Promise<void> {
  const launcherMenu = await openExplorerPlusMenu(page);
  await expect(launcherMenu.getByRole("menuitem", { name: "Review", exact: true })).toBeVisible();
  await expect(
    launcherMenu.getByRole("menuitem", { name: "Review agent", exact: true }),
  ).toHaveCount(0);
  await expect(
    launcherMenu.getByRole("menuitem", { name: "Review main only", exact: true }),
  ).toHaveCount(0);
  await expect(
    launcherMenu.getByRole("menuitem", { name: "Other review", exact: true }),
  ).toBeVisible();
  await expect(
    launcherMenu.getByRole("menuitem", { name: "Review summary", exact: true }),
  ).toBeVisible();
  await expect(
    launcherMenu.getByRole("menuitem", { name: "Other review summary", exact: true }),
  ).toBeVisible();
  await launcherMenu.getByRole("menuitem", { name: "Review", exact: true }).click();
  await expect(
    page.getByText(`Review workspace ${workspace.workspaceId}`, { exact: true }),
  ).toBeVisible();

  await launchExplorerPluginView(page, "Other review");
  await expect(
    page.getByText(`Other review workspace ${workspace.workspaceId}`, { exact: true }),
  ).toBeVisible();
  await launchExplorerPluginView(page, "Review summary");
  const tabs = page.getByTestId("workspace-explorer-sidebar").getByTestId("workspace-tabs-row");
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
  const menuBeforeClose = await openExplorerPlusMenu(page);
  await expect(menuBeforeClose.getByRole("menuitem", { name: /^Files/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await files.click({ button: "right", position: { x: 12, y: 13 } });
  await page.getByRole("menuitem", { name: "Close", exact: true }).click();
  await expect(files).toHaveCount(0);
  await launchExplorerPluginView(page, /^Files/);
  await expect(files).toHaveCount(1);
  const restoredMenu = await openExplorerPlusMenu(page);
  await expect(restoredMenu.getByRole("menuitem", { name: /^Files/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

async function verifyExplorerPluginIgnoresFocusedAgent(
  page: Page,
  workspace: SeededWorkspace,
): Promise<void> {
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Focused agent",
    model: "ten-second-stream",
    modeId: "load-test",
  });
  await page.goto(buildAgentRoute(workspace.workspaceId, agent.id));
  await expect(
    page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true }),
  ).toHaveAttribute("aria-selected", "true");
  const menu = await openExplorerPlusMenu(page);
  await expect(menu.getByRole("menuitem", { name: "Review agent", exact: true })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Other review agent", exact: true })).toHaveCount(
    0,
  );
  await menu.getByRole("menuitem", { name: "Review", exact: true }).click();
  await expect(
    page.getByText(`Review workspace ${workspace.workspaceId}`, { exact: true }),
  ).toBeVisible();
}

test.describe("Explorer sidebar, upgrade migration, and plugin tabs", () => {
  test("migrates retired fileExplorerOpen state and toggles both sidebars with Mod+.", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-surface-upgrade-" });
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    try {
      await seedRetiredSidebarState(page);
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await test.step("retired flag does not render a second explorer and migrates out", () =>
        verifyRetiredSidebarFlagMigrated(page));
      await test.step("Mod+. collapses and restores both sidebars", () =>
        verifyModDotTogglesBothSidebars(page, modifier));
    } finally {
      await workspace.cleanup();
    }
  });

  test("manages default Files/Changes tabs, context menus, and dragged agent tabs", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-sidebar-tabs-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      const mainTabsBefore = await page
        .getByTestId("workspace-pane-main")
        .locator('[data-testid^="workspace-tab-"]')
        .count();

      await test.step("starts with Files and Changes and toggles without changing main", () =>
        verifyExplorerDefaultsAndToggle(page, mainTabsBefore));
      await test.step("Explorer + menu excludes Files, Changes, and terminal profiles", () =>
        verifyExplorerPlusMenuExclusions(page));
      await test.step("Files and Changes omit inline X and support context-menu close/restore", () =>
        verifyExplorerTabContextCloseAndBulkClose(page));
      await test.step("Mod+T belongs to main pane and agents drag into Explorer", () =>
        verifyModTAndAgentDragIntoExplorer(page, workspace));
    } finally {
      await workspace.cleanup();
    }
  });

  test("tablet prototype keeps Explorer tabs when resizing down to a phone", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "tablet-explorer-" });
    try {
      await verifyTabletDraftSurvivesCompactResize(page, workspace.workspaceId);
    } finally {
      await workspace.cleanup();
    }
  });

  test("retains Explorer host across theme cycles, compact reorder, and file sheets", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-compact-lifetime-" });
    try {
      await writeFile(`${workspace.repoPath}/sheet-marker.txt`, "Explorer sheet marker\n");
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await verifyExplorerHostRetainedAcrossFoldAndSheet(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("retains populated code/diff editors across appearance, theme cycles, and folding", async ({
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
      const editor = page.getByTestId("file-source-editor").filter({ visible: true });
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
      await expect(explorerSidebar(page).getByTestId("git-diff-canvas")).toBeVisible();

      await page.keyboard.press("Control+,");
      await openSettingsSection(page, "appearance");
      await page.getByLabel("Code font size", { exact: true }).fill("19");
      await page.getByLabel("Code font size", { exact: true }).press("Tab");
      await clickSettingsBackToWorkspace(page);

      await expectElementConnected(instance!);
      await expect(text).toContainText("unsaved local edit");
      expect(await scroller.evaluate((node) => node.scrollTop)).toBe(scrollBefore);

      await cycleThemeAndWaitForChange(page);
      await expectElementConnected(instance!);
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
      await expectElementConnected(explorerEditor!);
      await expect(text).toContainText("retained Explorer edit");
    } finally {
      await workspace.cleanup();
    }
  });

  test("retains Explorer chat drafts, terminal attachments, and main editor comment shortcut", async ({
    page,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "explorer-chat-appearance-",
      title: "Retained chat",
      model: "ten-second-stream",
      initialPrompt: "Show the retention marker",
      featureValues: {
        mockAssistantResponse: "Explorer populated paragraph.\n\n```ts\nconst retained = 42;\n```",
      },
    });

    try {
      await writeFile(`${workspace.cwd}/comment.cs`, "public class Example {}");
      await openAgentRoute(page, workspace);
      await expect(
        page.getByRole("button", { name: "Select model (Ten second stream)" }),
      ).toBeVisible();
      await ensureExplorerSidebar(page);
      await dragTabIntoExplorer(page, `agent_${workspace.agentId}`);

      const explorer = explorerSidebar(page);
      await expect(
        explorer.getByRole("button", { name: "Select model (Ten second stream)" }),
      ).toBeVisible();
      await expect(
        explorer.getByText("Explorer populated paragraph.", { exact: true }),
      ).toBeVisible();
      const composer = explorer.getByRole("textbox", { name: "Message agent..." });
      await composer.fill("Unsubmitted Explorer draft");
      const composerNode = await composer.elementHandle();

      await page.keyboard.press("Control+,");
      await openSettingsSection(page, "appearance");
      await page.getByLabel("Content font size", { exact: true }).fill("20");
      await page.getByLabel("Content font size", { exact: true }).press("Tab");
      await clickSettingsBackToWorkspace(page);

      await expectElementConnected(composerNode!);
      await expectComposerText(composer, "Unsubmitted Explorer draft");
      await cycleThemeAndWaitForChange(page);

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
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await cycleThemeAndWaitForChange(page);

      await expectElementConnected(terminalNode!);
      expect(gate.getClientRequestCount("subscribe_terminal_request")).toBe(1);
      await explorer.getByTestId(`workspace-tab-agent_${workspace.agentId}`).click();
      await expectElementConnected(composerNode!);
      await expectComposerText(composer, "Unsubmitted Explorer draft");

      await openFilesPanel(page);
      await openFileFromExplorer(page, "comment.cs");
      await explorer.getByTestId(`workspace-tab-agent_${workspace.agentId}`).click();
      const csEditor = page.getByLabel("Source editor for comment.cs").getByRole("textbox");
      await expect(csEditor).toBeVisible();
      await csEditor.press(process.platform === "darwin" ? "Meta+Slash" : "Control+Slash");
      await expect(csEditor).toHaveText("// public class Example {}");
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

    await workspace.navigateTo();
    const explorer = await ensureExplorerSidebar(page);
    await openFilesPanel(page);
    await expect(
      explorer
        .getByTestId("file-explorer-tree-scroll")
        .getByText("startup-repro.txt", { exact: true }),
    ).toBeVisible();
    await waitForWorkspaceInReplicaCache(page, workspace.workspaceId);

    await gate.drop();
    await page.reload();
    await gate.waitForBlockedConnection();
    await expect(explorer).toBeVisible();
    await restoreHostConnection(gate);
    await expect(
      explorer
        .getByTestId("file-explorer-tree-scroll")
        .getByText("startup-repro.txt", { exact: true }),
    ).toBeVisible();
    await expect(explorer.getByText("Host is not connected", { exact: true })).toHaveCount(0);

    await gate.drop();
    await gate.waitForBlockedConnection();
    await explorer.getByPlaceholder("Search files").fill("startup-repro");
    await restoreHostConnection(gate);
    await expect(
      explorer.getByTestId("file-filter-results").getByText("startup-repro.txt", { exact: true }),
    ).toBeVisible();
    await expect(explorer.getByText("Host is not connected", { exact: true })).toHaveCount(0);
  });

  test("Explorer opens and closes plugin workspace panel tabs independently without inheriting agent context", async ({
    page,
  }) => {
    const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    const previousConfig = await client.getDaemonConfig();
    const workspace = await seedWorkspace({ repoPrefix: "explorer-plugin-menu-" });
    const first = await writeExplorerPanelPlugin("explorer-review", "Review");
    const second = await writeExplorerPanelPlugin("explorer-other", "Other review");
    try {
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(first);
      await client.installDirectoryPlugin(second);
      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoWorkspace(page, workspace.workspaceId);
      await approveClientPluginsInUi(page, ["explorer-review", "explorer-other"]);

      await test.step("the + menu opens compatible workspace panels and tracks independent tabs", () =>
        verifyExplorerPluginLauncherAndTabs(page, workspace));
      await test.step("focusing an agent does not add agent panels to Explorer", () =>
        verifyExplorerPluginIgnoresFocusedAgent(page, workspace));
    } finally {
      await client.removePlugin("explorer-review");
      await client.removePlugin("explorer-other");
      await client.patchDaemonConfig({
        pluginsEnabled: previousConfig.config.pluginsEnabled ?? false,
      });
      await client.close();
      await workspace.cleanup();
      await rm(first, { recursive: true, force: true });
      await rm(second, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Explorer pane tab placement and split interactions
// ---------------------------------------------------------------------------

function agentTabChip(page: Page, agentId: string): Locator {
  return visible(page, `workspace-tab-agent_${agentId}`);
}

function draftTabChip(page: Page): Locator {
  return page.locator('[data-testid^="workspace-tab-draft_"]').filter({ visible: true });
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

function newTabPaneChild(page: Page): Locator {
  return page
    .getByTestId("split-group-child")
    .filter({ has: page.getByTestId("workspace-new-tab-panel") })
    .first();
}

async function emptyPaneBox(page: Page) {
  const paneChild = newTabPaneChild(page);
  await expect(paneChild).toBeVisible({ timeout: 15_000 });
  const box = await paneChild.boundingBox();
  expect(box).not.toBeNull();
  if (!box) throw new Error("New tab pane has no bounding box");
  return box;
}

async function paneBoxContainingChip(page: Page, chip: Locator) {
  const paneChild = page.getByTestId("split-group-child").filter({ has: chip }).first();
  await expect(paneChild).toBeVisible({ timeout: 15_000 });
  const box = await paneChild.boundingBox();
  expect(box).not.toBeNull();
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
  const target = await emptyPaneBox(page);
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

async function verifyLastSplitTabClosedWithExplorer(
  page: Page,
  workspaceId: string,
  options: { openExplorerFirst: boolean },
): Promise<void> {
  await gotoWorkspace(page, workspaceId);
  if (options.openExplorerFirst) {
    await page.getByRole("button", { name: "Open Explorer sidebar", exact: true }).click();
  } else {
    await openAgentDraftFromLauncher(page);
    await closeOnlyDraft(page);
    await expectNewLauncher(page);
  }
  await openAgentDraftFromLauncher(page);
  await moveOnlyDraftIntoRightSplit(page);
  await closeOnlyDraft(page);
  await expectNewLauncher(page);
  await page.reload();
  await expectNewLauncher(page);
}

async function verifyCorruptedExplorerLayoutRecovers(
  page: Page,
  withWorkspace: WithWorkspace,
): Promise<void> {
  const otherWorkspace = await withWorkspace({ prefix: "uncorrupted-explorer-" });
  await gotoWorkspace(page, otherWorkspace.workspaceId);
  await openAgentDraftFromLauncher(page);

  const workspace = await withWorkspace({ prefix: "saved-hidden-explorer-" });
  await gotoWorkspace(page, workspace.workspaceId);
  await expectNewLauncher(page);
  await seedCorruptedWorkspaceLayout(page, workspace.workspaceId);
  await page.reload();
  await expectNewLauncher(page);
  await gotoWorkspace(page, otherWorkspace.workspaceId);
  await expect(draftTabChip(page)).toHaveCount(1);
}

test.describe("Explorer pane tab placement", () => {
  test.use({ viewport: { width: 1900, height: 900 } });

  test("agents open in the main pane and New-tab splits keep the app usable", async ({
    page,
    withWorkspace,
    e2eWorkerClient,
  }) => {
    const workspace = await withWorkspace({ prefix: "explorer-pane-placement-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);
    await openAgentDraftFromLauncher(page);
    await expect(draftTabChip(page).first()).toBeVisible({ timeout: 30_000 });

    await openChangesTreePanel(page);
    await expect(visible(page, "changes-tree-panel").first()).toBeVisible();

    const agent = await e2eWorkerClient.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Explorer Placement Agent",
      modeId: "load-test",
      model: "ten-second-stream",
      initialPrompt: "stream please",
    });
    const agentId = agent.id;
    await expect(agentTabChip(page, agentId).first()).toBeVisible({ timeout: 30_000 });
    await expect(
      mainTabRow(page).first().getByTestId(`workspace-tab-agent_${agentId}`),
    ).toBeVisible();
    await expect(
      explorerTabRow(page).first().getByTestId(`workspace-tab-agent_${agentId}`),
    ).toHaveCount(0);
    await expect(visible(page, "changes-tree-panel").first()).toBeVisible();

    const draft = draftTabChip(page).first();
    await draft.hover();
    await page
      .locator('[data-testid^="workspace-draft-close-"]')
      .filter({ visible: true })
      .first()
      .click();
    await expect(draftTabChip(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(mainTabRow(page).first().locator('[data-testid^="workspace-tab-"]')).toHaveCount(
      1,
    );

    const chip = agentTabChip(page, agentId).first();
    const mainBox = await paneBoxContainingChip(page, chip);
    await dragChipTo(page, chip, {
      x: mainBox.x + mainBox.width * 0.06,
      y: mainBox.y + mainBox.height * 0.6,
    });
    await expect(mainTabRow(page)).toHaveCount(2, { timeout: 10_000 });
    await expect(explorerTabRow(page)).toHaveCount(1);
    await expect(page.getByTestId("workspace-new-tab-panel")).toBeVisible();

    expect(await page.evaluate("1 + 1")).toBe(2);
    await chip.click({ position: { x: 12, y: 13 }, timeout: 5_000 });
    await expect(chip).toHaveAttribute("aria-selected", "true", { timeout: 5_000 });
    await newTabPaneChild(page).click({ position: { x: 40, y: 120 }, timeout: 5_000 });

    const target = await emptyPaneBox(page);
    await dragChipTo(page, chip, {
      x: target.x + target.width / 2,
      y: target.y + target.height / 2,
    });
    await expect(page.getByTestId("workspace-new-tab-panel")).toHaveCount(0, { timeout: 10_000 });
    await agentTabChip(page, agentId)
      .first()
      .click({ position: { x: 12, y: 13 } });
    await visible(page, "workspace-explorer-toggle").first().click({ timeout: 5_000 });
  });

  test("closing the last split-born tab with hidden Explorer keeps a usable workspace", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "last-pane-hidden-explorer-" });
    await verifyLastSplitTabClosedWithExplorer(page, workspace.workspaceId, {
      openExplorerFirst: false,
    });
  });

  test("visible Explorer does not replace the last ordinary workspace pane", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "last-pane-visible-explorer-" });
    await verifyLastSplitTabClosedWithExplorer(page, workspace.workspaceId, {
      openExplorerFirst: true,
    });
  });

  test("reloading a saved hidden generated Explorer recovers a usable workspace", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    await verifyCorruptedExplorerLayoutRecovers(page, withWorkspace);
  });

  test("dragging a file tab into a split returns the previous pane to the tab you came from", async ({
    page,
    withWorkspace,
    e2eWorkerClient,
  }) => {
    const workspace = await withWorkspace({ prefix: "split-prev-tab-focus-" });
    await writeFile(path.join(workspace.repoPath, "notes.md"), "# Notes\nhello\n");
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

    const initialTabs = await readPaneTabIds(mainPane);
    const firstTab = mainPane.getByTestId(initialTabs[0]!);
    const secondTab = mainPane.getByTestId(initialTabs[1]!);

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
  });
});

// ---------------------------------------------------------------------------
// File explorer collapse/refresh, filter, and context actions
// ---------------------------------------------------------------------------

function filterInput(page: Page): Locator {
  return page.getByTestId("files-filter-input");
}

function filterMatches(page: Page): Locator {
  return page.locator('[data-testid^="file-filter-row-"][aria-selected]');
}

function filterMatch(page: Page, name: string): Locator {
  return filterMatches(page).filter({ hasText: name });
}

async function refreshFiles(page: Page): Promise<void> {
  const refresh = page.getByRole("button", { name: "Refresh files", exact: true });
  await refresh.click();
  await expect(refresh).toBeEnabled();
}

async function verifyCollapseAndExternalRefresh(page: Page, repoPath: string): Promise<void> {
  await expandFolder(page, "assets");
  await expectExplorerEntryVisible(page, "logo.png");
  await openFileFromExplorer(page, "logo.png");
  await expectFileTabOpen(page, "assets/logo.png");

  await collapseFolder(page, "assets");
  await expectExplorerEntryHidden(page, "logo.png");

  await expandFolder(page, "docs");
  await expectExplorerEntryVisible(page, "guide.md");
  await collapseFolder(page, "docs");
  await expectExplorerEntryHidden(page, "guide.md");

  await writeFile(path.join(repoPath, "docs/NEW.md"), "# New output\n");
  await refreshFiles(page);
  await expandFolder(page, "docs");
  await expectExplorerEntryVisible(page, "guide.md");
  await expectExplorerEntryVisible(page, "NEW.md");

  await writeFile(path.join(repoPath, "docs/NEXT.md"), "# New output\n");
  await refreshFiles(page);
  await expectExplorerEntryVisible(page, "NEXT.md");
}

async function verifyDelayedCollapseAndRestoringRefresh(
  page: Page,
  gate: DaemonWebSocketGate,
  repoPath: string,
): Promise<void> {
  await collapseFolder(page, "docs");
  await expectExplorerEntryHidden(page, "guide.md");
  const delayedHold = gate.holdNextDirectoryListingResponse("docs");
  await page.reload();
  await openFileExplorer(page);
  await expandFolder(page, "docs");
  await delayedHold.waitForHeld();
  await collapseFolder(page, "docs");
  await writeFile(path.join(repoPath, "docs/DELAYED.md"), "# Delayed\n");
  await refreshFiles(page);
  delayedHold.release();
  await expandFolder(page, "docs");
  await expectExplorerEntryVisible(page, "DELAYED.md");

  const restoredHold = gate.holdNextDirectoryListingResponse("docs");
  await page.reload();
  await openFileExplorer(page);
  await restoredHold.waitForHeld();
  await refreshFiles(page);
  await expectExplorerEntryVisible(page, "guide.md");
  restoredHold.release();
  await expectExplorerEntryVisible(page, "guide.md");
}

test.describe("File explorer collapse and refresh", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({
      repoPrefix: "file-explorer-collapse-",
      repo: {
        files: [
          { path: "assets/logo.png", content: "image bytes for explorer e2e\n" },
          { path: "docs/guide.md", content: "# Guide\n" },
        ],
      },
    });
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  test("collapses an image folder and refreshes neighboring folder contents", async ({ page }) => {
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await verifyCollapseAndExternalRefresh(page, workspace.repoPath);
  });

  test("Files Refresh ignores stale replies and preserves restoring expanded folders", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await expandFolder(page, "docs");
    await expectExplorerEntryVisible(page, "guide.md");
    await verifyDelayedCollapseAndRestoringRefresh(page, gate, workspace.repoPath);
  });
});

async function verifyFilterMatchesAndReveal(page: Page): Promise<void> {
  await expandFolder(page, "docs");
  await expectExplorerEntryVisible(page, "guide.md");

  await filterInput(page).fill("report");
  await expect(filterMatches(page)).toHaveCount(1);
  await expect(filterMatch(page, "report.csv")).toContainText("data/nested");
  await expect(filterMatch(page, "report.csv").locator('[draggable="true"]')).toHaveCount(1);

  await filterMatch(page, "report.csv").click({ button: "right" });
  const menu = page.getByTestId(/file-filter-row-\d+-context-menu$/);
  for (const name of [
    "Reveal in Files",
    "Copy path",
    "Copy relative path",
    "Download",
    "Rename",
    "Delete",
  ]) {
    await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
  }
  await expect(menu.getByRole("menuitem", { name: "New file", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await filterMatch(page, "report.csv").click();
  await expectFileTabOpen(page, "data/nested/report.csv");

  await filterInput(page).press("Escape");
  await expect(filterInput(page)).toHaveValue("");
  await expectExplorerEntryVisible(page, "guide.md");
  await expectExplorerEntryHidden(page, "report.csv");

  await filterInput(page).fill("zzz-no-such-file");
  await expect(page.getByText("No matching files", { exact: true })).toBeVisible();
  await page.getByTestId("files-filter-clear").click();
  await expect(filterInput(page)).toHaveValue("");
  await expectExplorerEntryVisible(page, "guide.md");

  await filterInput(page).fill("report");
  await filterMatch(page, "report.csv").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reveal in Files", exact: true }).click();
  await expect(filterInput(page)).toHaveValue("");
  await expect(
    page.locator('[data-testid^="file-explorer-row-"][aria-selected="true"]'),
  ).toContainText("report.csv");
}

async function verifyFilterRenameAndDelete(page: Page): Promise<void> {
  await filterInput(page).fill("guide");
  await filterMatch(page, "guide.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const nameInput = page.getByTestId("file-explorer-name-input");
  await nameInput.fill("guide-v2.md");
  await nameInput.press("Enter");
  await expect(filterMatch(page, "guide-v2.md")).toBeVisible();

  page.once("dialog", (dialog) => void dialog.accept());
  await filterMatch(page, "guide-v2.md").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(page.getByText("No matching files", { exact: true })).toBeVisible();
}

test.describe("File explorer filter", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({ repoPrefix: "file-explorer-filter-" });
    await mkdir(path.join(workspace.repoPath, "data/nested"), { recursive: true });
    await writeFile(path.join(workspace.repoPath, "data/nested/report.csv"), "name,total\n");
    await mkdir(path.join(workspace.repoPath, "docs"), { recursive: true });
    await writeFile(path.join(workspace.repoPath, "docs/guide.md"), "# Guide\n");
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  test("opens a matching folder in the tree and lists its cold parent once", async ({ page }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await filterInput(page).fill("nested");
    await filterMatch(page, "nested").first().click();

    await expect(filterInput(page)).toHaveValue("");
    await expectExplorerEntryVisible(page, "report.csv");
    await expect(
      page.locator('[data-testid^="file-explorer-row-"][aria-selected="true"]'),
    ).toContainText("nested");
    const dataListings = gate
      .getClientRequests("file_explorer_request")
      .filter((request) => request.mode === "list" && request.path === "data");
    expect(dataListings).toHaveLength(1);
  });

  test("filters files across collapsed folders, reveals matches, and renames/deletes matches", async ({
    page,
  }) => {
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await test.step("filter finds files in collapsed folders and supports context actions", () =>
      verifyFilterMatchesAndReveal(page));
    await test.step("renames and deletes a match without leaving the filter", () =>
      verifyFilterRenameAndDelete(page));
  });
});

function rowAncestor(locator: Locator): Locator {
  return locator.locator("xpath=ancestor::*[starts-with(@data-testid, 'file-explorer-row-')][1]");
}

async function waitForDialogResult(
  page: Page,
  action: "accept" | "dismiss",
  trigger: () => Promise<void>,
): Promise<string> {
  const messagePromise = new Promise<string>((resolve) => {
    page.once("dialog", async (dialog) => {
      const message = dialog.message();
      await (action === "accept" ? dialog.accept() : dialog.dismiss());
      resolve(message);
    });
  });
  await trigger();
  return messagePromise;
}

async function verifyCreateAndNestedFolderCollapse(page: Page): Promise<void> {
  const nameInput = page.getByTestId("file-explorer-name-input");
  await page.getByTestId("files-new-folder").click();
  await expect(nameInput).toBeVisible();
  await nameInput.press("Tab");
  await expect(nameInput).toBeHidden();

  await page.getByTestId("files-new-file").click();
  await nameInput.fill("README.md");
  await nameInput.press("Enter");
  await expect(page.getByText('"README.md" already exists', { exact: true })).toBeVisible();

  const emptyArea = page.getByTestId("files-empty-area");
  await expect(emptyArea).toBeVisible();
  const emptyAreaBounds = await emptyArea.boundingBox();
  expect(emptyAreaBounds).not.toBeNull();
  await emptyArea.click({
    button: "right",
    position: { x: emptyAreaBounds!.width / 2, y: emptyAreaBounds!.height - 24 },
  });
  await expect(page.getByTestId("files-empty-area-new-file")).toBeVisible();
  await page.getByTestId("files-empty-area-new-folder").click();
  await nameInput.fill("folder");
  await nameInput.press("Enter");
  await expect(fileExplorerEntry(page, "folder")).toBeVisible();

  await fileExplorerEntry(page, "folder").click({ button: "right" });
  await page.getByText("New file", { exact: true }).click();
  await nameInput.fill("child.txt");
  await nameInput.press("Enter");
  await expect(fileExplorerEntry(page, "child.txt")).toBeVisible();

  await fileExplorerEntry(page, "folder").click({ button: "right" });
  await page.getByText("New folder", { exact: true }).click();
  await nameInput.fill("nested");
  await nameInput.press("Enter");
  await fileExplorerEntry(page, "nested").click({ button: "right" });
  await page.getByText("New folder", { exact: true }).click();
  await nameInput.fill("deep");
  await nameInput.press("Enter");
  await expect(fileExplorerEntry(page, "deep")).toBeVisible();

  await fileExplorerEntry(page, "folder").click({ button: "right" });
  await page.getByText("Collapse folder", { exact: true }).click();
  await expect(fileExplorerEntry(page, "child.txt")).toBeHidden();
  await expect(fileExplorerEntry(page, "nested")).toBeHidden();
  await expect(fileExplorerEntry(page, "deep")).toBeHidden();

  await fileExplorerEntry(page, "folder").click();
  await expect(fileExplorerEntry(page, "child.txt")).toBeVisible();
  await expect(fileExplorerEntry(page, "nested")).toBeVisible();
  await expect(fileExplorerEntry(page, "deep")).toBeHidden();
  await fileExplorerEntry(page, "nested").click();
  await expect(fileExplorerEntry(page, "deep")).toBeVisible();
}

async function verifyRenameCopyPathAndDelete(page: Page): Promise<void> {
  const nameInput = page.getByTestId("file-explorer-name-input");
  await page.getByTestId("files-new-file").click();
  await nameInput.fill("created.txt");
  await nameInput.press("Enter");
  await expect(fileExplorerEntry(page, "created.txt")).toBeVisible();
  await fileExplorerEntry(page, "created.txt").dblclick();
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

  const folderRow = rowAncestor(fileExplorerEntry(page, "folder"));
  const fileRow = rowAncestor(fileExplorerEntry(page, "created.txt"));
  await expect(folderRow.locator("svg")).toHaveCount(1);
  await expect(fileRow.locator("svg")).toHaveCount(1);

  await folderRow.click();
  await expect(folderRow).toHaveAttribute("aria-selected", "true");
  await expect(fileExplorerEntry(page, "child.txt")).toBeHidden();
  await folderRow.click();
  await expect(folderRow).toHaveAttribute("aria-selected", "true");
  await expect(fileExplorerEntry(page, "child.txt")).toBeVisible();

  await fileExplorerEntry(page, "folder").click({ button: "right" });
  await page.getByText("Rename", { exact: true }).click();
  await nameInput.fill("renamed-folder");
  await nameInput.press("Tab");
  await expect(fileExplorerEntry(page, "renamed-folder")).toBeVisible();
  await expect(fileExplorerEntry(page, "folder")).toBeHidden();
  await expect(fileExplorerEntry(page, "child.txt")).toBeVisible();
  const renamedFolderRow = rowAncestor(fileExplorerEntry(page, "renamed-folder"));
  await expect(renamedFolderRow).toHaveAttribute("aria-selected", "true");

  await fileExplorerEntry(page, "created.txt").click({ button: "right" });
  await expect(fileRow).toHaveAttribute("aria-selected", "true");
  await expect(renamedFolderRow).toHaveAttribute("aria-selected", "false");
  const menu = page.getByTestId(/file-explorer-row-\d+-context-menu$/);
  await expect(menu).toBeVisible();
  await page.getByText("Copy path", { exact: true }).click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.getByTestId(/file-explorer-row-\d+-context-menu-backdrop$/).click({ button: "right" });
  await expect(menu).toBeHidden();

  await fileExplorerEntry(page, "created.txt").click({ button: "right" });
  await page.getByText("Rename", { exact: true }).click();
  await expect(nameInput).toHaveValue("created.txt");
  await nameInput.press("Escape");
  await expect(fileExplorerEntry(page, "created.txt")).toBeVisible();

  await fileExplorerEntry(page, "created.txt").click({ button: "right" });
  await page.getByText("Rename", { exact: true }).click();
  await nameInput.fill("README.md");
  await nameInput.press("Enter");
  await expect(page.getByText('"README.md" already exists', { exact: true })).toBeVisible();

  await fileExplorerEntry(page, "created.txt").click({ button: "right" });
  await page.getByText("Rename", { exact: true }).click();
  await nameInput.fill("renamed.txt");
  await nameInput.press("Tab");
  await expect(fileExplorerEntry(page, "renamed.txt")).toBeVisible();
  await expect(fileExplorerEntry(page, "created.txt")).toBeHidden();

  await fileExplorerEntry(page, "renamed.txt").click({ button: "right" });
  await page.getByText("Copy relative path", { exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("renamed.txt");

  await fileExplorerEntry(page, "renamed.txt").click({ button: "right" });
  const cancelledMsg = await waitForDialogResult(page, "dismiss", () =>
    page.getByText("Delete", { exact: true }).click(),
  );
  expect(cancelledMsg).toContain("renamed.txt");
  await expect(fileExplorerEntry(page, "renamed.txt")).toBeVisible();

  await fileExplorerEntry(page, "renamed.txt").click({ button: "right" });
  const deleteMsg = await waitForDialogResult(page, "accept", () =>
    page.getByText("Delete", { exact: true }).click(),
  );
  expect(deleteMsg).toContain("renamed.txt");
  await expect(fileExplorerEntry(page, "renamed.txt")).toBeHidden();

  await fileExplorerEntry(page, "renamed-folder").click({ button: "right" });
  const folderDeleteMsg = await waitForDialogResult(page, "accept", () =>
    page.getByText("Delete", { exact: true }).click(),
  );
  expect(folderDeleteMsg).toContain("renamed-folder");
  await expect(fileExplorerEntry(page, "renamed-folder")).toBeHidden();
  await expect(fileExplorerEntry(page, "child.txt")).toBeHidden();
}

async function verifyDuplicateEntries(page: Page, repoPath: string): Promise<void> {
  await fileExplorerEntry(page, "duplicate-source.txt").click({ button: "right" });
  await page.getByTestId(/file-explorer-row-\d+-duplicate$/).click();
  await expect(fileExplorerEntry(page, "duplicate-source copy.txt")).toBeVisible();
  await expectFileTextOnDisk(
    path.join(repoPath, "duplicate-source copy.txt"),
    "duplicate contents",
  );

  await fileExplorerEntry(page, "duplicate-source.txt").click({ button: "right" });
  await page.getByTestId(/file-explorer-row-\d+-duplicate$/).click();
  await expect(fileExplorerEntry(page, "duplicate-source copy 2.txt")).toBeVisible();

  await fileExplorerEntry(page, "duplicate-folder").click({ button: "right" });
  await page.getByTestId(/file-explorer-row-\d+-duplicate$/).click();
  await expect(fileExplorerEntry(page, "duplicate-folder copy")).toBeVisible();
  await expectFileTextOnDisk(
    path.join(repoPath, "duplicate-folder copy", "nested.txt"),
    "nested contents",
  );
}

async function verifyDeleteFailure(
  page: Page,
  gate: DaemonWebSocketGate,
  workspaceId: string,
): Promise<void> {
  const deleteRoute = gate.routeClientRequests((request) => {
    if (request.type !== "fs.entry.delete.request") return null;
    if (typeof request.cwd !== "string" || typeof request.path !== "string") return null;
    return {
      respond: {
        type: "fs.entry.delete.response",
        payload: {
          cwd: request.cwd,
          path: request.path,
          success: false,
          error: "Injected delete failure",
        },
      },
    };
  }, "Injected delete failure");
  await gotoWorkspace(page, workspaceId);
  await openFileExplorer(page);

  const readme = fileExplorerEntry(page, "README.md");
  await readme.click({ button: "right" });
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByText("Delete", { exact: true }).click();
  await expect(page.getByTestId("app-toast-message")).toContainText("Injected delete failure");
  await expect(readme).toBeVisible();
  deleteRoute.remove();
}

async function verifyDisconnectDropOnCreate(
  page: Page,
  gate: DaemonWebSocketGate,
  workspaceId: string,
): Promise<void> {
  await gotoWorkspace(page, workspaceId);
  await openFileExplorer(page);

  let dropped = false;
  const dropRoute = gate.routeClientRequests((request) => {
    if (
      !dropped &&
      typeof request.type === "string" &&
      (request.type.startsWith("fs.entry.") || request.type === "checkout.discard_changes.request")
    ) {
      dropped = true;
      return "drop";
    }
    return null;
  }, "Context action connection failed");

  await page.getByTestId("files-new-file").click();
  const nameInput = page.getByTestId("file-explorer-name-input");
  await nameInput.fill("disconnected.txt");
  await nameInput.press("Enter");
  await expect.poll(() => dropped).toBe(true);
  await expect(page.getByText(/Context action connection failed/i)).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    page.getByTestId("file-explorer-tree-scroll").getByText("disconnected.txt", { exact: true }),
  ).toHaveCount(0);
  dropRoute.remove();
}

async function verifyUnsupportedCapabilitiesHidden(
  page: Page,
  gate: DaemonWebSocketGate,
  workspaceId: string,
): Promise<void> {
  gate.setServerMessageTransformer((message) => {
    if (
      message.type === "status" &&
      message.payload &&
      typeof message.payload === "object" &&
      (message.payload as { status?: unknown }).status === "server_info"
    ) {
      const payload = message.payload as { features?: Record<string, unknown> };
      payload.features = {
        ...payload.features,
        fsEntryOps: false,
        fsEntryDuplicate: false,
        checkoutDiscardChanges: false,
      };
      return true;
    }
    return false;
  });

  await gotoWorkspace(page, workspaceId);
  await openFileExplorer(page);
  await expect(page.getByTestId("files-new-file")).toHaveCount(0);
  await expect(page.getByTestId("files-new-folder")).toHaveCount(0);
  await fileExplorerEntry(page, "README.md").click({ button: "right" });
  const filesMenu = page.getByTestId(/file-explorer-row-\d+-context-menu$/);
  await expect(filesMenu.getByText("Rename", { exact: true })).toHaveCount(0);
  await expect(filesMenu.getByText("Duplicate", { exact: true })).toHaveCount(0);
  await expect(filesMenu.getByText("Delete", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await openChangesPanel(page);
  await expect(page.getByTestId("diff-file-0")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("diff-file-0-toggle").click({ button: "right" });
  await expect(page.getByTestId("diff-file-0-duplicate")).toHaveCount(0);
  await expect(page.getByTestId("diff-file-0-revert")).toHaveCount(0);
}

async function verifyDownload404AndRetry(
  page: Page,
  testInfo: TestInfo,
  missingName: string,
  missingPath: string,
  missingSource: Buffer,
  workspaceUrl: string,
): Promise<void> {
  await page.route(
    "**/api/files/download?*",
    async (route) => {
      await rm(missingPath);
      await route.continue();
    },
    { times: 1 },
  );
  await fileExplorerEntry(page, missingName).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  await expect(
    page.getByText("Failed to download file (HTTP 404).", { exact: true }),
  ).toBeVisible();
  expect(page.url()).toBe(workspaceUrl);

  await writeFile(missingPath, missingSource);
  const downloaded = await downloadFileFromExplorer(page, missingName);
  const savedFile = testInfo.outputPath(missingName);
  await downloaded.saveAs(savedFile);
  expect(await readFile(savedFile)).toEqual(missingSource);
  expect(page.url()).toBe(workspaceUrl);
}

test.describe("File explorer context actions and downloads", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({ repoPrefix: "file-explorer-context-actions-" });
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  test("creates, renames, copies, duplicates, and deletes entries", async ({ context, page }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const sourceFilePath = path.join(workspace.repoPath, "duplicate-source.txt");
    const sourceFolderPath = path.join(workspace.repoPath, "duplicate-folder");
    await writeFile(sourceFilePath, "duplicate contents", "utf8");
    await mkdir(sourceFolderPath);
    await writeFile(path.join(sourceFolderPath, "nested.txt"), "nested contents", "utf8");

    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await test.step("create drafts, empty-area folder creation, and nested collapse", () =>
      verifyCreateAndNestedFolderCollapse(page));
    await test.step("rename, copy path, and delete files and folders", () =>
      verifyRenameCopyPathAndDelete(page));
    await test.step("duplicate files and folders with collision-free names", () =>
      verifyDuplicateEntries(page, workspace.repoPath));
  });

  test("delete failure surfaces an error and keeps the file", async ({ page }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await verifyDeleteFailure(page, gate, workspace.workspaceId);
  });

  test("connection drop on entry creation surfaces an error without adding the entry", async ({
    page,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await verifyDisconnectDropOnCreate(page, gate, workspace.workspaceId);
  });

  test("unsupported file operations and revert actions stay hidden", async ({ page }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await writeFile(path.join(workspace.repoPath, "README.md"), "# Changed while testing\n");
    await verifyUnsupportedCapabilitiesHidden(page, gate, workspace.workspaceId);
  });

  test("downloads files over direct TCP from explorer and binary preview, recovering from 404", async ({
    page,
  }, testInfo) => {
    const fileName = "rapport données.bin";
    const source = Buffer.from([0, 1, 2, 127, 128, 255, 10]);
    await writeFile(path.join(workspace.workspaceDirectory, fileName), source);
    const missingName = "removed-during-download.bin";
    const missingPath = path.join(workspace.workspaceDirectory, missingName);
    const missingSource = Buffer.from([0, 1, 2, 255]);
    await writeFile(missingPath, missingSource);

    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    const workspaceUrl = page.url();

    const daemonRequest = page.waitForRequest("**/api/files/download?*");
    const downloaded = await downloadFileFromExplorer(page, fileName);
    const requestUrl = new URL((await daemonRequest).url());
    expect(requestUrl.port).toBe(getE2EDaemonPort());
    expect(requestUrl.searchParams.get("token")).toBeTruthy();
    expect(new URL(downloaded.url()).protocol).toBe("blob:");
    expect(downloaded.suggestedFilename()).toBe(fileName);
    const explorerSaved = testInfo.outputPath(`explorer-${fileName}`);
    await downloaded.saveAs(explorerSaved);
    expect(await downloaded.failure()).toBeNull();
    expect(await readFile(explorerSaved)).toEqual(source);

    await openFileFromExplorer(page, fileName);
    const previewDownload = await downloadFileFromPreview(page);
    expect(previewDownload.suggestedFilename()).toBe(fileName);
    const previewSaved = testInfo.outputPath(`preview-${fileName}`);
    await previewDownload.saveAs(previewSaved);
    expect(await previewDownload.failure()).toBeNull();
    expect(await readFile(previewSaved)).toEqual(source);

    await test.step("recovers after HTTP 404 download error", () =>
      verifyDownload404AndRetry(
        page,
        testInfo,
        missingName,
        missingPath,
        missingSource,
        workspaceUrl,
      ));
  });
});

// ---------------------------------------------------------------------------
// File change conflicts, delayed file transitions, and view scroll persistence
// ---------------------------------------------------------------------------

async function recordFileCallouts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const callouts: string[] = [];
    const recordAlert = (alert: Element) => {
      const text = alert.textContent?.trim();
      if (text && !callouts.includes(text)) callouts.push(text);
    };
    const observer = new MutationObserver((records) => {
      for (const mutation of records) {
        if (
          !(mutation.target instanceof Element) ||
          !mutation.target.closest('[data-testid="workspace-file-pane"]')
        ) {
          continue;
        }
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches('[role="alert"]')) recordAlert(node);
          for (const alert of node.querySelectorAll('[role="alert"]')) recordAlert(alert);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    Object.assign(globalThis, { __PASEO_RECORDED_FILE_CALLOUTS__: callouts });
  });
}

function recordedFileCallouts(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (globalThis as typeof globalThis & { __PASEO_RECORDED_FILE_CALLOUTS__?: string[] })
        .__PASEO_RECORDED_FILE_CALLOUTS__ ?? [],
  );
}

async function openFileInWorkspace(page: Page, filename: string): Promise<void> {
  await openFileExplorer(page);
  await openFileFromExplorer(page, filename);
  await expectFileTabOpen(page, filename);
}

async function openTrackedFile(
  page: Page,
  withWorkspace: WithWorkspace,
  input: { prefix: string; relativePath: string; content: string | Uint8Array },
): Promise<string> {
  const workspace = await withWorkspace({ prefix: input.prefix });
  const filePath = path.join(workspace.repoPath, input.relativePath);
  if (typeof input.content === "string") {
    await writeFile(filePath, input.content, "utf8");
  } else {
    await writeFile(filePath, input.content);
  }
  await workspace.navigateTo();
  await openFileInWorkspace(page, input.relativePath);
  return filePath;
}

async function typeEditorReplacement(page: Page, content: string): Promise<void> {
  const editor = visibleEditor(page);
  await editor.click();
  await editor.press("Control+A");
  await editor.type(content);
}

async function expectOnlyFileCallout(page: Page, title: string): Promise<void> {
  await expect(fileCallout(page)).toHaveCount(1);
  await expect(fileCallout(page)).toContainText(title);
  await expect(visibleFilePane(page).getByText(title, { exact: true })).toHaveCount(1);
}

async function expectDeletedFileNotice(page: Page): Promise<void> {
  await expectOnlyFileCallout(page, "File deleted on disk");
  await expect(fileCallout(page)).toContainText("The open copy is preserved.");
  await expect(visibleFilePane(page).getByText("Changed on disk", { exact: true })).toHaveCount(0);
  await expect(fileCallout(page).getByRole("button", { name: "Overwrite" })).toHaveCount(0);
  await expect(fileCallout(page).getByRole("button", { name: "Reload" })).toHaveCount(0);
}

async function verifyCleanReplacementAndDeleteNotice(page: Page, repoPath: string): Promise<void> {
  const mdPath = path.join(repoPath, "inventory.md");
  await openFileInWorkspace(page, "inventory.md");
  await expect(visibleFilePane(page).getByText("Before", { exact: true })).toBeVisible();
  await unlink(mdPath);
  await expectDeletedFileNotice(page);
  await expect(visibleFilePane(page).getByText("Before", { exact: true })).toBeVisible();
  await writeFile(mdPath, "# After\n", "utf8");
  await expect(visibleFilePane(page).getByText("After", { exact: true })).toBeVisible();
  await expect(fileCallout(page)).toHaveCount(0);

  const deletedPath = path.join(repoPath, "deleted.ts");
  await openFileInWorkspace(page, "deleted.ts");
  await expect(visibleEditor(page)).toContainText("const present = true;");
  await recordFileCallouts(page);
  await unlink(deletedPath);
  await expectDeletedFileNotice(page);
  await expect
    .poll(() => recordedFileCallouts(page))
    .toEqual(expect.arrayContaining([expect.stringContaining("File deleted on disk")]));
  await expect(visibleEditor(page)).toContainText("const present = true;");
}

async function verifyDirectoryReplacementAndDirtyReload(
  page: Page,
  repoPath: string,
  gate: DaemonWebSocketGate,
): Promise<void> {
  const relativePath = "retry.ts";
  const retryPath = path.join(repoPath, relativePath);
  await openFileInWorkspace(page, relativePath);
  await expect(visibleEditor(page)).toContainText("const before = true;");
  await unlink(retryPath);
  await mkdir(retryPath);
  await gate.waitForFileUpdate(relativePath, "error");
  await expect(visibleEditor(page)).toContainText("const before = true;");
  await rm(retryPath, { recursive: true });
  await writeFile(retryPath, "const after = true;\n", "utf8");
  await expect(visibleEditor(page)).toContainText("const after = true;");
  await expect(fileCallout(page)).toHaveCount(0);

  const conflictPath = path.join(repoPath, "source.ts");
  await openFileInWorkspace(page, "source.ts");
  await typeEditorReplacement(page, "const local = true;\n");
  await writeFile(conflictPath, "const external = true;\n", "utf8");
  await expectOnlyFileCallout(page, "Changed on disk");
  await expect(fileCallout(page).getByRole("button", { name: "Overwrite" })).toBeEnabled();
  await expect(fileCallout(page).getByRole("button", { name: "Reload" })).toBeEnabled();
  page.once("dialog", (dialog) => dialog.accept());
  await fileCallout(page).getByRole("button", { name: "Reload" }).click();
  await expect(visibleEditor(page)).toContainText("const external = true;");
  await expect(fileCallout(page)).toHaveCount(0);
}

test.describe("Workspace file change conflicts", () => {
  test("temporary write gap never renders a disk-change callout", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const relativePath = "temporary-gap.ts";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-temporary-gap-",
      relativePath,
      content: "const preserved = true;\n",
    });
    await expect(visibleEditor(page)).toContainText("const preserved = true;");
    await recordFileCallouts(page);

    const parkedPath = `${filePath}.saving`;
    gate.holdFileReads(relativePath);
    await rename(filePath, parkedPath);
    await gate.waitForFileUpdate(relativePath, "missing");
    await gate.waitForHeldFileRead();
    await writeFile(filePath, await readFile(parkedPath));
    await unlink(parkedPath);
    gate.releaseHeldFileRead();

    await typeEditorReplacement(page, "const local = true;\n");
    await expect.poll(() => readFile(filePath, "utf8")).toContain("const local = true;");
    await expect(fileCallout(page)).toHaveCount(0);
    await expect.poll(() => recordedFileCallouts(page)).toEqual([]);
  });

  test("identical atomic rewrite never renders a disk-change callout", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const relativePath = "identical-rewrite.ts";
    const content = "const preserved = true;\n";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-identical-rewrite-",
      relativePath,
      content,
    });
    await gate.waitForFileSubscription(relativePath);
    await recordFileCallouts(page);

    gate.holdNextReadyFileUpdate(relativePath);
    await writeFile(`${filePath}.tmp`, content, "utf8");
    await rename(`${filePath}.tmp`, filePath);
    await gate.waitForHeldReadyFileUpdate();
    await typeEditorReplacement(page, "const local = true;\n");
    gate.releaseHeldReadyFileUpdate();

    await expect.poll(() => readFile(filePath, "utf8")).toContain("const local = true;");
    await expect(fileCallout(page)).toHaveCount(0);
    await expect.poll(() => recordedFileCallouts(page)).toEqual([]);
  });

  test("save watcher refresh never replays the pre-save buffer", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const relativePath = "save-refresh.ts";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-save-refresh-",
      relativePath,
      content: "const before = true;\n",
    });
    await expect(visibleEditor(page)).toContainText("const before = true;");
    await recordFileCallouts(page);
    gate.holdNextReadyFileUpdate(relativePath);

    await typeEditorReplacement(page, "const saved = true;\n");
    await expect.poll(() => readFile(filePath, "utf8")).toContain("const saved = true;");
    await gate.waitForHeldReadyFileUpdate();
    await installEditorMutationRecorder(page);
    gate.releaseHeldReadyFileUpdate();

    await writeFile(filePath, "const afterSave = true;\n", "utf8");
    await expect(visibleEditor(page)).toContainText("const afterSave = true;");
    const snapshots = await collectEditorMutationSnapshots(page);
    assertSavedSequenceWithoutBeforeReplay(snapshots);
    await expect(fileCallout(page)).toHaveCount(0);
    await expect.poll(() => recordedFileCallouts(page)).toEqual([]);
  });

  test("deletion, directory replacement, clean replacement, and dirty reload conflict", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const workspace = await withWorkspace({ prefix: "file-conflict-lifecycle-" });
    await writeFile(path.join(workspace.repoPath, "inventory.md"), "# Before\n", "utf8");
    await writeFile(path.join(workspace.repoPath, "deleted.ts"), "const present = true;\n", "utf8");
    await writeFile(path.join(workspace.repoPath, "retry.ts"), "const before = true;\n", "utf8");
    await writeFile(path.join(workspace.repoPath, "source.ts"), "const before = true;\n", "utf8");
    await workspace.navigateTo();

    await test.step("deleted and cleanly replaced files preserve open copy and clear notice", () =>
      verifyCleanReplacementAndDeleteNotice(page, workspace.repoPath));
    await test.step("directory replacement recovers and dirty conflict reloads", () =>
      verifyDirectoryReplacementAndDirtyReload(page, workspace.repoPath, gate));
  });
});

async function installEditorMutationRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const pane = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="workspace-file-pane"]'),
    ].find((el) => el.offsetParent !== null);
    if (!pane) throw new Error("Expected visible workspace file pane before recording");
    const snapshots: string[] = [];
    const recordEditor = () => {
      const editor = [
        ...pane.querySelectorAll<HTMLElement>('[data-testid="file-source-editor"] .cm-content'),
      ].find((el) => el.offsetParent !== null);
      if (editor) snapshots.push(editor.textContent ?? "");
    };
    recordEditor();
    const observer = new MutationObserver(recordEditor);
    observer.observe(pane, { childList: true, subtree: true, characterData: true });
    Object.assign(window, {
      __savedEditorObserver: observer,
      __savedEditorSnapshots: snapshots,
    });
  });
}

async function collectEditorMutationSnapshots(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const scope = window as typeof window & {
      __savedEditorSnapshots?: string[];
      __savedEditorObserver?: MutationObserver;
    };
    scope.__savedEditorObserver?.disconnect();
    return scope.__savedEditorSnapshots ?? [];
  });
}

function assertSavedSequenceWithoutBeforeReplay(snapshots: string[]): void {
  const savedIndex = snapshots.findIndex((text) => text.includes("const saved = true;"));
  expect(savedIndex).toBeGreaterThanOrEqual(0);
  const afterSaveIndex = snapshots.findIndex(
    (text, index) => index >= savedIndex && text.includes("const afterSave = true;"),
  );
  expect(afterSaveIndex).toBeGreaterThanOrEqual(savedIndex);
  expect(snapshots.some((text) => text.includes("const before = true;"))).toBe(false);
}

async function openSourceA(page: Page): Promise<void> {
  await openFileExplorer(page);
  await expandFolder(page, "src");
  await openFileFromExplorer(page, "a.ts");
  await expect(page.getByText("export const sourceA = true;")).toBeVisible({ timeout: 30_000 });
}

async function assertHeldFileTransition(
  page: Page,
  targetPath: string,
  finalText: string,
  gate: DaemonWebSocketGate,
): Promise<void> {
  await page.evaluate(() => {
    (
      window as typeof window & { __fileTransitionOriginalChip?: Element | null }
    ).__fileTransitionOriginalChip = document.querySelector(
      '[data-testid="workspace-tab-file_src/a.ts"]',
    );
  });
  await page.evaluate((tabTestId) => {
    const timeline: Array<{ chip: boolean; loading: boolean; unavailable: boolean }> = [];
    const sample = () => {
      const next = {
        chip: Boolean(document.querySelector(`[data-testid="${tabTestId}"]`)),
        loading: Boolean(document.querySelector('[data-testid="file-preview-loading"]')),
        unavailable: Boolean(document.querySelector('[data-testid="file-preview-unsupported"]')),
      };
      if (JSON.stringify(timeline.at(-1)) !== JSON.stringify(next)) timeline.push(next);
    };
    sample();
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    Object.assign(window, {
      __fileTransitionTimeline: timeline,
      __fileTransitionObserver: observer,
    });
  }, `workspace-tab-file_${targetPath}`);
  await openFileFromExplorer(page, targetPath.split("/").pop() as string);
  await gate.waitForHeldFileRead();

  const targetChip = page.getByTestId(`workspace-tab-file_${targetPath}`).first();
  await expect(targetChip).toBeVisible();
  await expect(targetChip).toContainText(targetPath.split("/").pop() as string);
  await expect(page.getByTestId("file-preview-loading")).toBeVisible();
  await expect(page.getByTestId("file-preview-unsupported")).toHaveCount(0);
  await expect(page.getByText("export const sourceA = true;")).toHaveCount(0);

  const chipIdentity = await page.evaluate((tabTestId) => {
    const originalChip =
      (window as typeof window & { __fileTransitionOriginalChip?: Element | null })
        .__fileTransitionOriginalChip ?? null;
    const currentChip = document.querySelector(`[data-testid="${tabTestId}"]`);
    return {
      originalStillConnected: originalChip?.isConnected ?? false,
      sameNode: originalChip === currentChip,
    };
  }, `workspace-tab-file_${targetPath}`);
  expect(chipIdentity).toEqual({ originalStillConnected: true, sameNode: true });

  const heldTimeline = await page.evaluate(
    () =>
      (
        window as typeof window & {
          __fileTransitionTimeline?: Array<{
            chip: boolean;
            loading: boolean;
            unavailable: boolean;
          }>;
        }
      ).__fileTransitionTimeline ?? [],
  );
  expect(heldTimeline).toContainEqual(expect.objectContaining({ chip: true, loading: true }));
  expect(heldTimeline).not.toContainEqual(expect.objectContaining({ unavailable: true }));
  const descriptorIndex = heldTimeline.findIndex((sample) => sample.chip);
  expect(heldTimeline.slice(descriptorIndex)).not.toContainEqual(
    expect.objectContaining({ chip: false }),
  );

  gate.releaseHeldFileRead();
  await expect(page.getByText(finalText)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("file-preview-loading")).toHaveCount(0);
  const timeline = await page.evaluate(() => {
    const scope = window as typeof window & {
      __fileTransitionTimeline?: Array<{ chip: boolean; loading: boolean; unavailable: boolean }>;
      __fileTransitionObserver?: MutationObserver;
    };
    scope.__fileTransitionObserver?.disconnect();
    return scope.__fileTransitionTimeline ?? [];
  });
  expect(
    timeline.filter((sample, index) => sample.loading && !timeline[index - 1]?.loading),
  ).toHaveLength(1);
}

test.describe("File target transitions", () => {
  let workspace: SeededWorkspace;

  test.beforeAll(async () => {
    workspace = await seedWorkspace({
      repoPrefix: "file-transition-",
      repo: {
        files: [
          { path: "src/a.ts", content: "export const sourceA = true;\n" },
          { path: "src/b.ts", content: "export const sourceB = true;\n" },
          { path: "docs/b.md", content: "# Markdown B\n" },
        ],
      },
    });
  });

  test.afterAll(async () => workspace?.cleanup());

  test("keeps the Markdown descriptor and loading state stable through a real delayed read", async ({
    page,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openSourceA(page);
    await expandFolder(page, "docs");
    gate.holdFileReads("docs/b.md");
    await assertHeldFileTransition(page, "docs/b.md", "Markdown B", gate);
  });

  test("keeps the source descriptor and loading state stable through a real delayed read", async ({
    page,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openSourceA(page);
    gate.holdFileReads("src/b.ts");
    await assertHeldFileTransition(page, "src/b.ts", "export const sourceB = true;", gate);
  });
});

// ---------------------------------------------------------------------------
// File Preview/Source scroll persistence
// ---------------------------------------------------------------------------

type FileView = "markdown preview" | "html preview" | "source";

const LONG_MARKDOWN = Array.from(
  { length: 200 },
  (_, i) => `## Section ${i}\n\nParagraph ${i}.\n`,
).join("\n");
const LONG_HTML = `<!doctype html><html><body>${Array.from(
  { length: 200 },
  (_, i) => `<h2>Section ${i}</h2><p>Paragraph ${i}</p>`,
).join("")}</body></html>`;

async function viewScroll(page: Page, view: FileView, offset?: number): Promise<number> {
  if (view === "html preview") {
    return htmlPreview(page)
      .document.locator("html")
      .evaluate((root, target) => {
        const previewWindow = root.ownerDocument.defaultView;
        if (!previewWindow) throw new Error("The HTML preview frame is not loaded.");
        if (target !== undefined) previewWindow.scrollTo(0, target);
        return previewWindow.scrollY;
      }, offset);
  }
  return page.evaluate(
    (input) => {
      const isElVisible = (element: HTMLElement) => element.offsetParent !== null;
      let scroller: HTMLElement | null;
      if (input.view === "source") {
        scroller =
          [...document.querySelectorAll<HTMLElement>(".cm-scroller")].find(isElVisible) ?? null;
      } else {
        scroller =
          [
            ...document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
          ].find(isElVisible) ?? null;
        while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 10)) {
          scroller = scroller.parentElement;
        }
      }
      if (!scroller) throw new Error(`No visible scroller for the ${input.view}.`);
      if (input.offset !== undefined) scroller.scrollTop = input.offset;
      return scroller.scrollTop;
    },
    { view, offset },
  );
}

async function scrollDownAndSettle(page: Page, view: FileView): Promise<number> {
  await expect(async () => {
    expect(await viewScroll(page, view, 1200)).toBeGreaterThan(1000);
  }).toPass({ timeout: 15_000 });
  let previous = await viewScroll(page, view);
  await expect
    .poll(async () => {
      const current = await viewScroll(page, view);
      const settled = current > 1000 && current === previous;
      previous = current;
      return settled;
    })
    .toBe(true);
  return previous;
}

async function verifyMarkdownAndSourceScrollOffsets(page: Page): Promise<void> {
  await openFileFromExplorer(page, "long.md");
  await expect(page.getByTestId("file-mode-preview")).toBeVisible({ timeout: 30_000 });

  const previewOffset = await scrollDownAndSettle(page, "markdown preview");
  await page.getByTestId("file-mode-source").click();
  await expect(page.getByTestId("file-source-editor")).toBeVisible();
  const sourceOffset = await scrollDownAndSettle(page, "source");

  await page.getByTestId("file-mode-preview").click();
  await expect(page.getByTestId("markdown-preview-frame")).toBeVisible();
  await expect
    .poll(() => viewScroll(page, "markdown preview"), { timeout: 5_000 })
    .toBe(previewOffset);

  await page.getByTestId("file-mode-source").click();
  await expect.poll(() => viewScroll(page, "source"), { timeout: 5_000 }).toBe(sourceOffset);
}

async function verifyHtmlPreviewScrollOffset(page: Page): Promise<void> {
  await openFileFromExplorer(page, "long.html");
  await expect(page.getByTestId("file-mode-preview")).toBeVisible({ timeout: 30_000 });
  await expect(htmlPreview(page).document.getByRole("heading", { level: 2 }).first()).toBeVisible({
    timeout: 30_000,
  });

  const htmlOffset = await scrollDownAndSettle(page, "html preview");
  await page.getByTestId("file-mode-source").click();
  await expect(page.getByTestId("file-source-editor")).toBeVisible();
  await page.getByTestId("file-mode-preview").click();
  await expect(htmlPreview(page).document.getByRole("heading", { level: 2 }).first()).toBeVisible({
    timeout: 30_000,
  });

  await expect.poll(() => viewScroll(page, "html preview"), { timeout: 5_000 }).toBe(htmlOffset);
}

test("Preview and Source preserve independent scroll offsets for Markdown and HTML", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "file-view-scroll-" });
  await writeFile(path.join(workspace.repoPath, "long.md"), LONG_MARKDOWN);
  await writeFile(path.join(workspace.repoPath, "long.html"), LONG_HTML);
  await workspace.navigateTo();
  await openFileExplorer(page);

  await test.step("Markdown preview and Source preserve their own scroll offsets", () =>
    verifyMarkdownAndSourceScrollOffsets(page));
  await test.step("HTML preview keeps its scroll offset after showing Source", () =>
    verifyHtmlPreviewScrollOffset(page));
});

// ---------------------------------------------------------------------------
// CodeMirror editing, Markdown/HTML previews, and assistant file links
// ---------------------------------------------------------------------------

function htmlPreview(page: Page) {
  const pane = visibleFilePane(page);
  return {
    host: pane.getByTestId("file-html-preview"),
    document: pane.frameLocator('[data-testid="file-html-preview"]'),
  };
}

async function selectFileView(page: Page, view: "Preview" | "Source"): Promise<void> {
  const option = page.getByTestId("file-panel-bar").getByRole("button", {
    name: view,
    exact: true,
  });
  await option.click();
  await expect(option).toHaveAttribute("aria-selected", "true");
}

function fileReadCount(gate: DaemonWebSocketGate, fileName: string): number {
  return gate
    .getClientRequests("file_explorer_request")
    .filter((request) => request.mode === "file" && String(request.path).endsWith(fileName)).length;
}

async function expectMarkdownImageLoaded(page: Page, name: string): Promise<void> {
  const image = page.getByRole("button", { name, exact: true });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
}

async function expectPageHandlesFragment(
  page: Page,
  handler: "Document" | "Window",
): Promise<void> {
  const preview = htmlPreview(page);
  await preview.document
    .getByRole("link", { name: `${handler} handled jump`, exact: true })
    .click();
  await expect(preview.document.getByRole("status")).toHaveText(`${handler} handled click`);
  await expect(
    preview.document.getByRole("heading", { name: "Target section" }),
  ).not.toBeInViewport();
  expect(await preview.document.locator("body").evaluate(() => location.hash)).toBe("");
  expect(await preview.document.locator("body").evaluate(() => window.scrollY)).toBe(0);
}

async function seedAgentWithFileLink(input: { target: string; fileName: string; content: string }) {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "file-editing-chat-link-",
    title: "Chat file link e2e",
    initialPrompt: [
      "Generate a title and a git branch name for a coding agent from the user prompt and attachments.",
      "Return JSON only with fields 'title' and 'branch'.",
      "",
      "<user-prompt>",
      `Open \`${input.target}\` now`,
      "</user-prompt>",
    ].join("\n"),
  });
  await writeFile(path.join(session.cwd, input.fileName), input.content, "utf8");
  return session;
}

function replyLink(page: Page, name: string): Locator {
  return page.getByTestId("assistant-message").getByRole("link", { name, exact: true });
}

function linkMenu(page: Page): Locator {
  return page.getByTestId("markdown-link-menu");
}

async function expectMenuItems(page: Page, names: string[]): Promise<void> {
  await expect(linkMenu(page).getByRole("menuitem")).toHaveText(names);
}

async function dismissLinkMenu(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(linkMenu(page)).toHaveCount(0);
}

async function verifyCommentTogglingAcrossLanguages(page: Page, repoPath: string): Promise<void> {
  const sources = [
    { filename: "comment.ts", content: "const value = 1;", commented: "// const value = 1;" },
    { filename: "comment.py", content: "value = 1", commented: "# value = 1" },
    { filename: "comment.css", content: "body {}", commented: "/* body {} */" },
  ];
  for (const source of sources) {
    await openFileInWorkspace(page, source.filename);
    await visibleEditor(page).click();
    await visibleEditor(page).press("ControlOrMeta+/");
    await expect(visibleEditor(page)).toHaveText(source.commented);
    await expectFileTextOnDisk(path.join(repoPath, source.filename), source.commented);
    await visibleEditor(page).press("ControlOrMeta+/");
    await expect(visibleEditor(page)).toHaveText(source.content);
    await expectFileTextOnDisk(path.join(repoPath, source.filename), source.content);
  }
}

async function verifyMarkdownWrapVsCodeScroll(page: Page): Promise<void> {
  await openFileInWorkspace(page, "notes.md");
  await selectFileView(page, "Source");
  const markdownScroller = visibleEditor(page).locator(
    "xpath=ancestor::*[contains(@class, 'cm-scroller')][1]",
  );
  await expect
    .poll(() => markdownScroller.evaluate((el) => el.scrollWidth === el.clientWidth))
    .toBe(true);

  await openFileInWorkspace(page, "source.ts");
  const sourceScroller = visibleEditor(page).locator(
    "xpath=ancestor::*[contains(@class, 'cm-scroller')][1]",
  );
  await expect
    .poll(() => sourceScroller.evaluate((el) => el.scrollWidth > el.clientWidth))
    .toBe(true);
}

async function verifyBomAndCrlfPreserved(page: Page, windowsPath: string): Promise<void> {
  await openFileInWorkspace(page, "windows.ts");
  await visibleEditor(page).fill("const saved = true;\nconst normalized = true;\n");
  await visibleEditor(page).press("Control+s");

  const expected = Buffer.from(
    "\uFEFFconst saved = true;\r\nconst normalized = true;\r\n",
    "utf8",
  ).toString("hex");
  await expect.poll(async () => (await readFile(windowsPath)).toString("hex")).toBe(expected);
}

async function verifyUnsavedDraftCloseWarning(page: Page, draftPath: string): Promise<void> {
  await openFileInWorkspace(page, "draft.ts");
  await visibleEditor(page).fill("const local = 2;\n");
  await writeFile(draftPath, "const external = 3;\n", "utf8");
  await expect(page.getByTestId("file-conflict-alert")).toBeVisible();
  await expect(page.getByTestId("workspace-tab-modified-file_draft.ts")).toBeVisible();

  const closePrompt = await waitForDialogResult(page, "dismiss", async () => {
    await page
      .getByTestId("workspace-tab-file_draft.ts")
      .filter({ visible: true })
      .first()
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Close", exact: true }).click();
  });
  expect(closePrompt).toContain("Closing it will discard the draft.");
  await expect(page.getByTestId("file-source-editor")).toBeVisible();
  await expect(page.getByTestId("workspace-tab-modified-file_draft.ts")).toBeVisible();
}

async function verifyMarkdownLiveRefreshAndSourceSwitch(
  page: Page,
  gate: DaemonWebSocketGate,
  markdownPath: string,
): Promise<void> {
  await openFileInWorkspace(page, "notes.md");
  const filePane = visibleFilePane(page);
  const toolbar = page.getByTestId("file-panel-bar").filter({ visible: true });
  await expect(filePane.getByText("First heading", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview", exact: true })).toBeVisible();
  await expect(toolbar.getByLabel(/^File size/)).toBeVisible();
  await expect(toolbar.getByLabel("2 lines")).toBeVisible();

  await writeFile(markdownPath, "# Updated heading\n", "utf8");
  await expect(filePane.getByText("Updated heading", { exact: true })).toBeVisible();

  const reads = fileReadCount(gate, "notes.md");
  await selectFileView(page, "Source");
  await expect(page.getByTestId("file-source-editor")).toBeVisible();
  await expect(visibleEditor(page)).toContainText("# Updated heading");
  await expect(toolbar.getByLabel("Line 1, column 1")).toBeVisible();
  expect(fileReadCount(gate, "notes.md")).toBe(reads);

  await visibleEditor(page).fill("# Saved from source\n");
  await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).toBeVisible();
  await selectFileView(page, "Preview");
  await expect(
    filePane.getByRole("heading", { name: "Saved from source", exact: true }),
  ).toBeVisible();
  await expect(toolbar.getByLabel("Line 1, column 1")).toHaveCount(0);
  await expectFileTextOnDisk(markdownPath, "# Saved from source\n");
  await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).not.toBeVisible();
}

async function verifyRasterZoomReloadAndSvg(page: Page, imagePath: string): Promise<void> {
  await openFileInWorkspace(page, "pixel.png");
  const image = visibleFilePane(page).locator("img");
  await expect(image).toBeVisible();
  const imageCanvas = page.getByTestId("image-file-preview-canvas");
  await expect(imageCanvas).toBeVisible();
  await imageCanvas.hover();
  await page.getByTestId("zoomable-viewport-toolbar").hover();
  const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
  const resetZoom = page.getByRole("button", { name: "Reset view", exact: true });
  await expect(resetZoom).toBeDisabled();
  const transformedContent = imageCanvas.locator(":scope > div").first();
  const canvasBox = await imageCanvas.boundingBox();
  expect(canvasBox).not.toBeNull();
  for (let clicks = 0; clicks < 6; clicks += 1) {
    await zoomIn.click();
    const currentBox = await transformedContent.boundingBox();
    if (currentBox && currentBox.x + currentBox.width > canvasBox!.x + canvasBox!.width) break;
  }
  await expect(resetZoom).toBeEnabled();
  const beforePan = await transformedContent.boundingBox();
  expect(beforePan).not.toBeNull();
  expect(beforePan!.x + beforePan!.width).toBeGreaterThan(canvasBox!.x + canvasBox!.width);

  const dragStartX = canvasBox!.x + canvasBox!.width / 2;
  const dragStartY = canvasBox!.y + canvasBox!.height / 2;
  await page.mouse.move(dragStartX, dragStartY);
  await page.mouse.down();
  await page.mouse.move(dragStartX - 120, dragStartY - 40, { steps: 10 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const afterPan = await transformedContent.boundingBox();
      return Boolean(
        afterPan &&
        afterPan.x < beforePan!.x &&
        afterPan.x + afterPan.width < beforePan!.x + beforePan!.width,
      );
    })
    .toBe(true);

  await resetZoom.click();
  await expect(resetZoom).toBeDisabled();

  const initialSource = await image.getAttribute("src");
  await writeFile(imagePath, BLUE_PIXEL);
  await expect.poll(() => image.getAttribute("src")).not.toBe(initialSource);

  await openFileInWorkspace(page, "shape.svg");
  await expect(imageCanvas).toBeVisible();
  await expect(image).toBeVisible();
  await expect(image).toHaveJSProperty("naturalWidth", 240);
}

async function verifyHtmlLiveRefreshAndSourceSync(page: Page, htmlPath: string): Promise<void> {
  const preview = htmlPreview(page);
  await openFileInWorkspace(page, "plan.html");
  await expect(preview.host).toBeVisible();
  await expect(preview.host).toHaveAttribute("sandbox", /allow-scripts/);
  await expect(preview.host).not.toHaveAttribute("sandbox", /allow-same-origin/);
  await expect(preview.document.getByRole("heading", { name: "Visual plan" })).toBeVisible();

  await writeFile(
    htmlPath,
    "<!doctype html><html><body><h1>Updated plan</h1></body></html>",
    "utf8",
  );
  await expect(preview.document.getByRole("heading", { name: "Updated plan" })).toBeVisible();

  await selectFileView(page, "Source");
  await expect(page.getByTestId("file-source-editor")).toBeVisible();
  await expect(preview.host).toBeHidden();
  await writeFile(htmlPath, "<!doctype html><html><body><h1>Changed on disk</h1></body></html>");
  await expect(visibleEditor(page)).toContainText("Changed on disk");
  await selectFileView(page, "Preview");
  await expect(preview.document.getByRole("heading", { name: "Changed on disk" })).toBeVisible();

  await selectFileView(page, "Source");
  await visibleEditor(page).fill("<!doctype html><html><body><h1>Edited plan</h1></body></html>");
  await selectFileView(page, "Preview");
  await expect(preview.document.getByRole("heading", { name: "Edited plan" })).toBeVisible();
}

async function verifyHtmlFragmentsAndModifiedClicks(page: Page): Promise<void> {
  const preview = htmlPreview(page);
  await openFileInWorkspace(page, "fragments.html");
  await preview.document.getByRole("link", { name: "Jump to section" }).click();
  await expect(preview.document.getByRole("heading", { name: "Target section" })).toBeInViewport();
  expect(await preview.document.locator("body").evaluate(() => location.hash)).toBe("#section");
  expect(await preview.document.locator("body").evaluate(() => window.scrollY)).toBeGreaterThan(0);

  await openFileInWorkspace(page, "handled.html");
  await preview.document.getByRole("link", { name: "Handled jump" }).click();
  await expect(preview.document.locator("output")).toHaveText("Page handled click");
  await expect(
    preview.document.getByRole("heading", { name: "Target section" }),
  ).not.toBeInViewport();
  expect(await preview.document.locator("body").evaluate(() => location.hash)).toBe("");
  expect(await preview.document.locator("body").evaluate(() => window.scrollY)).toBe(0);

  await openFileInWorkspace(page, "defaults.html");
  await expectPageHandlesFragment(page, "Document");
  await expectPageHandlesFragment(page, "Window");
  await preview.document.getByRole("link", { name: "Whitespace jump", exact: true }).click();
  await expect(preview.document.getByRole("heading", { name: "Target section" })).toBeInViewport();
  await preview.document.getByRole("link", { name: "Percent jump", exact: true }).click();
  await expect(preview.document.getByRole("heading", { name: "Percent target" })).toBeInViewport();

  await openFileInWorkspace(page, "targets.html");
  const body = preview.document.locator("body");
  const nested = preview.document.getByText("Nested jump", { exact: true });
  await nested.click();
  await expect(preview.document.locator("output").first()).toHaveText("#section");
  await expect(preview.document.getByRole("heading", { name: "Target section" })).toBeInViewport();
  await expect(preview.document.locator("#section:target")).toHaveCount(1);

  await body.evaluate(() => window.scrollTo(0, 0));
  await nested.click();
  await expect(preview.document.getByRole("heading", { name: "Target section" })).toBeInViewport();

  await preview.document.getByRole("link", { name: "Named jump" }).click();
  await expect(preview.document.getByText("Named target", { exact: true })).toBeInViewport();
  await expect(preview.document.locator("output").first()).toHaveText("#legacy");

  await preview.document.getByRole("link", { name: "Encoded jump" }).click();
  await expect(preview.document.getByRole("heading", { name: "Encoded target" })).toBeInViewport();
  await expect(preview.document.locator("output").first()).toHaveText("#encoded%20section");
  const scrollY = await body.evaluate(() => window.scrollY);
  await preview.document.getByRole("link", { name: "Missing jump" }).click();
  expect(await body.evaluate(() => location.hash)).toBe("#missing");
  expect(await body.evaluate(() => window.scrollY)).toBe(scrollY);

  await preview.document.getByRole("link", { name: "Empty jump" }).click();
  await expect(preview.document.locator("output").first()).toHaveText("(empty)");
  expect(await body.evaluate(() => window.scrollY)).toBe(0);

  for (const modifier of ["Control", "Meta", "Shift", "Alt"] as const) {
    await nested.click({ modifiers: [modifier] });
    await expect(preview.document.locator("#modified")).toHaveText("false");
  }
  await nested.click({ button: "middle" });
  await expect(preview.document.locator("#modified")).toHaveText("false");
  expect(await body.evaluate(() => location.hash)).toBe("");
  expect(await body.evaluate(() => window.scrollY)).toBe(0);
}

async function verifyHtmlSandboxIsolation(page: Page, blockedRequests: string[]): Promise<void> {
  const preview = htmlPreview(page);
  await openFileInWorkspace(page, "probe.html");
  await expect(preview.document.getByRole("heading", { name: "Inline script ran" })).toBeVisible();
  await expect(preview.document.getByText("Standards mode enabled", { exact: true })).toBeVisible();
  await expect(
    preview.document.getByText("Network request blocked", { exact: true }),
  ).toBeVisible();
  expect(blockedRequests).toEqual([]);

  await openFileInWorkspace(page, "origin.html");
  await expect(preview.document.getByText("Parent DOM blocked", { exact: true })).toBeVisible();
  await expect(preview.document.getByText("Storage isolated", { exact: true })).toBeVisible();
  await expect(preview.document.getByText("Cookies blocked", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => window.localStorage.getItem("preview-storage-probe")),
  ).toBeNull();
}

test.describe("CodeMirror workspace file editing", () => {
  test("toggles comments using each file language's tokens", async ({ page, withWorkspace }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-comments-" });
    await writeFile(path.join(workspace.repoPath, "comment.ts"), "const value = 1;", "utf8");
    await writeFile(path.join(workspace.repoPath, "comment.py"), "value = 1", "utf8");
    await writeFile(path.join(workspace.repoPath, "comment.css"), "body {}", "utf8");
    await workspace.navigateTo();
    await verifyCommentTogglingAcrossLanguages(page, workspace.repoPath);
  });

  test("wraps Markdown while source code remains horizontally scrollable", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-wrap-" });
    const longLine = "word ".repeat(300);
    await writeFile(path.join(workspace.repoPath, "notes.md"), `${longLine}\n`, "utf8");
    await writeFile(
      path.join(workspace.repoPath, "source.ts"),
      `const value = "${longLine}";\n`,
      "utf8",
    );
    await workspace.navigateTo();
    await verifyMarkdownWrapVsCodeScroll(page);
  });

  test("preserves UTF-8 BOM and uses the first line separator after saving", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-bom-" });
    const windowsPath = path.join(workspace.repoPath, "windows.ts");
    await writeFile(
      windowsPath,
      Buffer.from("\uFEFFconst initial = true;\r\nconst mixed = true;\n", "utf8"),
    );
    await workspace.navigateTo();
    await verifyBomAndCrlfPreserved(page, windowsPath);
  });

  test("autosaves, saves immediately, resolves conflicts, warns on unsaved close, and restores live updates", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(120_000);
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const workspace = await withWorkspace({ prefix: "file-editing-source-" });
    const sourcePath = path.join(workspace.repoPath, "source.ts");
    const draftPath = path.join(workspace.repoPath, "draft.ts");
    await writeFile(sourcePath, "const initial = 1;\n", "utf8");
    await writeFile(draftPath, "const initial = 1;\n", "utf8");
    await Promise.all(
      ["one.ts", "two.ts", "three.ts", "four.ts"].map((fileName) =>
        writeFile(path.join(workspace.repoPath, fileName), `// ${fileName}\n`, "utf8"),
      ),
    );
    await workspace.navigateTo();
    await openFileInWorkspace(page, "source.ts");

    await expect(page.getByTestId("file-source-editor")).toBeVisible();
    await expect(page.getByLabel(/File size/)).toBeVisible();
    await expect(page.getByLabel(/lines/)).toBeVisible();
    await expect(page.getByTestId("file-preview-mode")).toHaveCount(0);

    await visibleEditor(page).fill("const autosaved = 2;\n");
    await expect(page.getByTestId("workspace-tab-modified-file_source.ts")).toBeVisible();
    await expect(page.getByLabel("Editor status dirty")).toBeVisible();
    await expect(page.getByLabel("Editor status clean")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("workspace-tab-modified-file_source.ts")).not.toBeVisible();
    await expectFileTextOnDisk(sourcePath, "const autosaved = 2;\n");

    await visibleEditor(page).fill("const immediate = 3;\n");
    await visibleEditor(page).press("Control+s");
    await expectFileTextOnDisk(sourcePath, "const immediate = 3;\n");

    await writeFile(sourcePath, "const external = 4;\nconst line = 2;\n", "utf8");
    await expect(visibleEditor(page)).toContainText("const external = 4;");
    await expect(page.getByLabel("3 lines")).toBeVisible();

    await visibleEditor(page).fill("const localWins = 5;\n");
    await writeFile(sourcePath, "const diskLoses = 6;\n", "utf8");
    await expect(page.getByTestId("file-conflict-alert")).toBeVisible();
    await page.getByRole("button", { name: "Overwrite", exact: true }).click();
    await expectFileTextOnDisk(sourcePath, "const localWins = 5;\n");
    for (const fileName of ["one.ts", "two.ts", "three.ts", "four.ts"]) {
      await openFileInWorkspace(page, fileName);
    }
    await openFileInWorkspace(page, "source.ts");
    await expect(visibleEditor(page)).toContainText("const localWins = 5;");

    await visibleEditor(page).fill("const discarded = 7;\n");
    await writeFile(sourcePath, "const diskWins = 8;\n", "utf8");
    await expect(page.getByTestId("file-conflict-alert")).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(visibleEditor(page)).toContainText("const diskWins = 8;");

    const subscriptionCount = gate.getClientRequestCount("fs.file.subscribe.request");
    await gate.drop();
    gate.restore();
    await expect
      .poll(() => gate.getClientRequestCount("fs.file.subscribe.request"), { timeout: 30_000 })
      .toBeGreaterThan(subscriptionCount);
    await writeFile(sourcePath, "const afterReconnect = 9;\n", "utf8");
    await expect(visibleEditor(page)).toContainText("const afterReconnect = 9;");

    await test.step("warns before closing a panel with an unsaved draft", () =>
      verifyUnsavedDraftCloseWarning(page, draftPath));
  });

  test("shows full path tooltip and keeps editor mode controls stable", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ colorScheme: "dark" });
    const workspace = await withWorkspace({ prefix: "file-editing-visuals-" });
    const relativePath = "src/deep/visuals.md";
    const sourcePath = path.join(workspace.repoPath, relativePath);
    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeFile(
      sourcePath,
      [...Array.from({ length: 11 }, (_, index) => `line ${index + 1}`), "abcdefghijklmnop"].join(
        "\n",
      ),
      "utf8",
    );

    await workspace.navigateTo();
    await openFileExplorer(page);
    await expandFolder(page, "src");
    await expandFolder(page, "deep");
    await openFileFromExplorer(page, "visuals.md");
    await expectFileTabOpen(page, relativePath);

    const fileTab = page.getByTestId(`workspace-tab-file_${relativePath}`).first();
    await fileTab.hover();
    await expect(page.getByTestId(`workspace-tab-tooltip-file_${relativePath}`)).toHaveText(
      relativePath,
    );
    await expect(page.getByTestId("file-panel-bar")).not.toContainText("visuals.md");
    await expect(page.getByTestId("file-preview-mode")).toBeVisible();
    await selectFileView(page, "Source");

    const content = visibleEditor(page);
    await expect(page.getByLabel("Line 1, column 1")).toBeVisible();
    await content.click();
    await content.press("ControlOrMeta+End");
    await expect(page.getByLabel(/Line 12, column \d+/)).toBeVisible();
    await content.press("ControlOrMeta+Home");
    await expect(page.getByLabel("Line 1, column 1")).toBeVisible();
    await content.press("ControlOrMeta+a");
    await content.pressSequentially("replaced");
    await expect(content).toHaveText("replaced");
  });

  test("persists Vim keybindings and reports Vim mode with cursor position", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "file-editing-vim-" });
    await writeFile(path.join(workspace.repoPath, "vim.ts"), "const vim = true;\n", "utf8");

    await page.goto("/settings/editor");
    const toggle = page.getByRole("switch", { name: "Vim keybindings" });
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await page.reload();
    await expect(page.getByRole("switch", { name: "Vim keybindings" })).toBeChecked();

    await workspace.navigateTo();
    await openFileInWorkspace(page, "vim.ts");
    await expect(page.getByLabel("Vim mode NORMAL")).toBeVisible();
    await expect(page.getByLabel("Line 1, column 1")).toBeVisible();
    await visibleEditor(page).click();
    await visibleEditor(page).press("i");
    await expect(page.getByLabel("Vim mode INSERT")).toBeVisible();
    await visibleEditor(page).press("Escape");
    await expect(page.getByLabel("Vim mode NORMAL")).toBeVisible();
  });

  test("renders lockfile and 11 MB plain source with bounded CodeMirror DOM", async ({ page }) => {
    test.setTimeout(90_000);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "file-source-budgets-",
      title: "Large sources",
      initialPrompt: "Generate a title and a git branch name. Return JSON only.",
    });
    const lockfile = `${'{"packages":['}${Array.from({ length: 42_000 }, (_, index) => `{"name":"package-${index}","version":"1.0.0"}`).join(",")}]}`;
    await writeFile(path.join(session.cwd, "package-lock.json"), lockfile, "utf8");
    await writeFile(
      path.join(session.cwd, "plain.txt"),
      "plain source\n".repeat(1_050_000),
      "utf8",
    );

    try {
      await openAgentRoute(page, session);
      await openFileInWorkspace(page, "package-lock.json");
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(visibleEditor(page)).toContainText('"package-0"');
      await expectLineCountBelow(page, 200);

      await openFileInWorkspace(page, "plain.txt");
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(visibleEditor(page)).toContainText("plain source");
      await expectLineCountBelow(page, 200);

      await page.getByTestId(`workspace-tab-agent_${session.agentId}`).first().click();
      await expect(page.getByTestId("message-input-root")).toBeVisible();
      await page.getByTestId("workspace-tab-file_plain.txt").first().click();
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
    } finally {
      await session.cleanup();
    }
  });

  test("refuses a file above the display budget and keeps its tab recoverable", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "file-source-unsupported-",
      title: "Unsupported large source",
      initialPrompt: "Generate a title and a git branch name. Return JSON only.",
    });
    await writeFile(path.join(session.cwd, "too-large.txt"), "x".repeat(51 * 1024 * 1024), "utf8");

    try {
      await openAgentRoute(page, session);
      await openFileInWorkspace(page, "too-large.txt");
      await expect(page.getByTestId("file-source-too-large")).toContainText(
        "This file is too large to display",
      );
      await page.getByTestId(`workspace-tab-agent_${session.agentId}`).first().click();
      await expect(page.getByTestId("message-input-root")).toBeVisible();
      await page.getByTestId("workspace-tab-file_too-large.txt").first().click();
      await expect(page.getByTestId("file-source-too-large")).toBeVisible();
    } finally {
      await session.cleanup();
    }
  });
});

test.describe("Markdown, image, and HTML file previews", () => {
  test("refreshes Markdown, relative images, raster zoom/reload, and SVG preview", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const gate = await getOrInstallDaemonWebSocketGate(page);
    const workspace = await withWorkspace({ prefix: "file-editing-preview-" });
    const markdownPath = path.join(workspace.repoPath, "notes.md");
    const imagePath = path.join(workspace.repoPath, "pixel.png");
    await writeFile(markdownPath, "# First heading\n", "utf8");
    await writeFile(imagePath, RED_PIXEL);
    await writeFile(
      path.join(workspace.repoPath, "shape.svg"),
      await readFile(path.resolve(__dirname, "../mobile/fixtures/native-preview.svg")),
    );
    await mkdir(path.join(workspace.repoPath, "docs"), { recursive: true });
    await mkdir(path.join(workspace.repoPath, "data", "cache"), { recursive: true });
    await writeFile(path.join(workspace.repoPath, "docs", "sibling.png"), RED_PIXEL);
    await writeFile(path.join(workspace.repoPath, "data", "cache", "hero.png"), RED_PIXEL);
    await writeFile(
      path.join(workspace.repoPath, "docs", "guide.md"),
      "# Guide\n\n![sibling](./sibling.png)\n\n![hero](../data/cache/hero.png?v=2#preview)\n",
      "utf8",
    );

    await workspace.navigateTo();
    await test.step("Markdown live refresh and single-read Preview <-> Source switching", () =>
      verifyMarkdownLiveRefreshAndSourceSwitch(page, gate, markdownPath));

    await test.step("renders local relative images inside Markdown preview", async () => {
      await expandFolder(page, "docs");
      await openFileFromExplorer(page, "guide.md");
      await expectFileTabOpen(page, "docs/guide.md");
      await expect(visibleFilePane(page).getByText("Guide", { exact: true })).toBeVisible();
      await expectMarkdownImageLoaded(page, "sibling");
      await expectMarkdownImageLoaded(page, "hero");
    });

    await test.step("zooms, reloads raster images on disk change, and renders SVG", () =>
      verifyRasterZoomReloadAndSvg(page, imagePath));
  });

  test("splits a pane over an HTML preview and keeps the preview interactive", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "html-preview-split-" });
    await writeFile(
      path.join(workspace.repoPath, "plan.html"),
      '<button onclick="this.textContent=123">Run</button>',
    );
    await workspace.navigateTo();
    await openFileInWorkspace(page, "plan.html");

    const preview = htmlPreview(page);
    const button = preview.document.getByRole("button");
    await expect(button).toBeVisible();
    const tab = page.getByTestId("workspace-tab-file_plan.html");
    const target = await preview.host.boundingBox();
    if (!target) throw new Error("Missing HTML preview");
    await dragChipTo(page, tab, {
      x: target.x + target.width * 0.95,
      y: target.y + target.height / 2,
    });

    await expect(
      page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true }),
    ).toHaveCount(2);
    await button.click();
    await expect(button).toHaveText("123");
  });

  test("previews HTML plans safely with live refresh and source sync", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-html-live-" });
    const htmlPath = path.join(workspace.repoPath, "plan.html");
    await writeFile(htmlPath, "<!doctype html><html><body><h1>Visual plan</h1></body></html>");
    await workspace.navigateTo();
    await verifyHtmlLiveRefreshAndSourceSync(page, htmlPath);
  });

  test("scrolls HTML fragment links, respects handlers, and guards modified clicks", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-html-fragments-" });
    await writeFile(
      path.join(workspace.repoPath, "fragments.html"),
      `<!doctype html><html><body>
<a href="#section">Jump to section</a>
<div style="height: 1200px"></div>
<h2 id="section">Target section</h2>
</body></html>`,
    );
    await writeFile(
      path.join(workspace.repoPath, "handled.html"),
      `<!doctype html><html><body>
<a href="#section" onclick="event.preventDefault(); document.querySelector('output').textContent = 'Page handled click'">Handled jump</a>
<output>Waiting for click</output>
<div style="height: 1200px"></div><h2 id="section">Target section</h2>
</body></html>`,
    );
    await writeFile(
      path.join(workspace.repoPath, "defaults.html"),
      `<!doctype html><html><body>
<nav style="position: fixed; top: 0; background: white">
<a href="#section" id="document-handler">Document handled jump</a>
<a href="#section" id="window-handler">Window handled jump</a>
<a href=" \t#section\n">Whitespace jump</a>
<a href="#100%">Percent jump</a>
<output>Waiting for click</output>
</nav>
<div style="height: 1200px"></div><h2 id="section">Target section</h2>
<div style="height: 1200px"></div><h2 id="100%">Percent target</h2>
<div style="height: 1200px"></div>
<script>
document.addEventListener('click', function(event) {
  if (event.target.id === 'document-handler') {
    event.preventDefault(); document.querySelector('output').textContent = 'Document handled click';
  }
});
window.addEventListener('click', function(event) {
  if (event.target.id === 'window-handler') {
    event.preventDefault(); document.querySelector('output').textContent = 'Window handled click';
  }
});
</script></body></html>`,
    );
    await writeFile(
      path.join(workspace.repoPath, "targets.html"),
      `<!doctype html><html><body>
<nav style="position: fixed; top: 0; background: white">
<a href="#section"><span>Nested jump</span></a>
<a href="#legacy">Named jump</a>
<a href="#encoded%20section">Encoded jump</a>
<a href="#missing">Missing jump</a>
<a href="#">Empty jump</a>
<output>Waiting for hashchange</output><output id="modified">Waiting for modified click</output>
</nav>
<div style="height: 1200px"></div><h2 id="section">Target section</h2>
<div style="height: 1200px"></div><a name="legacy">Named target</a>
<div style="height: 1200px"></div><h2 id="encoded section">Encoded target</h2>
<div style="height: 1200px"></div>
<script>
window.addEventListener('hashchange', function () { document.querySelector('output').textContent = location.hash || '(empty)'; });
function modifiedClick(event) {
  if (event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
    document.getElementById('modified').textContent = String(event.defaultPrevented);
    event.preventDefault();
  }
}
window.addEventListener('click', modifiedClick);
window.addEventListener('auxclick', modifiedClick);
window.addEventListener('contextmenu', modifiedClick);
</script></body></html>`,
    );
    await workspace.navigateTo();
    await verifyHtmlFragmentsAndModifiedClicks(page);
  });

  test("isolates HTML preview fetch egress, parent DOM, storage, and cookies", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-html-sandbox-" });
    await writeFile(
      path.join(workspace.repoPath, "probe.html"),
      `<!doctype html><html><head><title>probe</title></head><body>
<h1 id="script-result">Inline script did not run</h1>
<p id="network-result">Network request not attempted</p>
<p id="document-mode">Standards mode not detected</p>
<script>
  document.getElementById("script-result").textContent = "Inline script ran";
  if (document.compatMode === "CSS1Compat") {
    document.getElementById("document-mode").textContent = "Standards mode enabled";
  }
  var networkResult = document.getElementById("network-result");
  fetch("${BLOCKED_PREVIEW_URL}", { method: "POST", body: "repo-content" })
    .then(function () { networkResult.textContent = "Network request allowed"; })
    .catch(function () { networkResult.textContent = "Network request blocked"; });
</script>
</body></html>`,
    );
    await writeFile(
      path.join(workspace.repoPath, "origin.html"),
      `<!doctype html><html><body>
<p id="parent">?</p><p id="storage">?</p><p id="cookie">?</p>
<script>
  function report(id, label, probe) {
    try { probe(); document.getElementById(id).textContent = label + " reachable"; }
    catch (error) { document.getElementById(id).textContent = label + " blocked"; }
  }
  report("parent", "Parent DOM", function () { return parent.document.body; });
  report("cookie", "Cookies", function () { return document.cookie; });
  var seen = localStorage.getItem("app-storage-probe");
  localStorage.setItem("preview-storage-probe", "written");
  document.getElementById("storage").textContent = seen === null ? "Storage isolated" : "Storage shared";
</script>
</body></html>`,
    );

    const blockedRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(BLOCKED_PREVIEW_URL)) blockedRequests.push(request.url());
    });

    await workspace.navigateTo();
    await page.evaluate(() => window.localStorage.setItem("app-storage-probe", "app"));
    await verifyHtmlSandboxIsolation(page, blockedRequests);
  });
});

async function verifyOutsideBinaryLinkDownload(
  page: Page,
  testInfo: TestInfo,
  outsidePath: string,
  outsideBytes: Buffer,
): Promise<void> {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "outside-binary-",
    title: "Outside binary",
    initialPrompt: "Show the file",
    featureValues: { mockAssistantResponse: `[Open binary](${outsidePath})` },
  });
  try {
    await openAgentRoute(page, session);
    await page.getByRole("link", { name: "Open binary", exact: true }).first().click();
    const downloaded = await downloadFileFromPreview(page);
    expect(downloaded.suggestedFilename()).toBe("outside.bin");
    const savedFile = testInfo.outputPath("downloaded.bin");
    await downloaded.saveAs(savedFile);
    expect(await readFile(savedFile)).toEqual(outsideBytes);
  } finally {
    await session.cleanup();
  }
}

async function verifyMixedAssistantMarkdownFileLinks(page: Page): Promise<void> {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "mixed-markdown-links-",
    title: "Mixed file links",
    initialPrompt: "Show links",
    featureValues: {
      mockAssistantResponse: [
        "[Capture](.dev/tablet-review/capture.png)",
        "[Missing capture](.dev/tablet-review/missing.png)",
        "결과는 docs/요약.md에 있습니다.",
        "[报告](docs/reports/开户赠金.md)",
        "First `src/router.go:46`. Then `src/router.go:403`.",
      ].join(" "),
    },
  });
  try {
    await mkdir(path.join(session.cwd, ".dev/tablet-review"), { recursive: true });
    await writeFile(path.join(session.cwd, ".dev/tablet-review/capture.png"), RED_PIXEL);
    await mkdir(path.join(session.cwd, "docs/reports"), { recursive: true });
    await writeFile(path.join(session.cwd, "docs/요약.md"), "# 작업 요약\n");
    await writeFile(path.join(session.cwd, "docs/reports/开户赠金.md"), "# Report opened\n");
    await mkdir(path.join(session.cwd, "src"), { recursive: true });
    await writeFile(
      path.join(session.cwd, "src/router.go"),
      Array.from({ length: 450 }, (_, n) => `// line ${n + 1}`).join("\n"),
    );

    await openAgentRoute(page, session);
    const returnToAgent = () =>
      page.getByTestId(`workspace-tab-agent_${session.agentId}`).filter({ visible: true }).click();

    await page.getByRole("link", { name: "Capture", exact: true }).first().click();
    await expectFileTabOpen(page, ".dev/tablet-review/capture.png");
    await expect(page.getByTestId("image-file-preview-canvas")).toBeVisible();

    await returnToAgent();
    await page.getByRole("link", { name: "Missing capture", exact: true }).first().click();
    await expectFileTabOpen(page, ".dev/tablet-review/missing.png");
    await expect(page.getByText("File not found", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();

    await returnToAgent();
    const koreanLink = page.getByRole("link", { name: "docs/요약.md", exact: true });
    await expect(koreanLink).toBeVisible();
    await koreanLink.click();
    await expectFileTabOpen(page, "docs/요약.md");
    await expect(visibleFilePane(page).getByText("작업 요약", { exact: true })).toBeVisible();

    await returnToAgent();
    await page.getByRole("link", { name: "报告", exact: true }).first().click();
    await expectFileTabOpen(page, "docs/reports/开户赠金.md");
    await expect(visibleFilePane(page).getByText("Report opened", { exact: true })).toBeVisible();

    for (const line of [46, 403, 46]) {
      await returnToAgent();
      await page.getByText(`src/router.go:${line}`, { exact: true }).click();
      await expect(page.getByLabel(`Line ${line}, column 1`)).toBeVisible();
    }
  } finally {
    await session.cleanup();
  }
}

async function verifyPercentEncodedFileLinks(
  page: Page,
  order: "raw-first" | "href-first",
): Promise<void> {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "percent-link-cache-",
    title: "Distinct file links",
    initialPrompt: "Show both filenames",
    featureValues: { mockAssistantResponse: "Raw `literal%20.md`. [Decoded](literal%20.md)." },
  });
  try {
    await writeFile(path.join(session.cwd, "literal%20.md"), "# Literal filename\n");
    await writeFile(path.join(session.cwd, "literal .md"), "# Decoded filename\n");
    await openAgentRoute(page, session);
    const links = order === "raw-first" ? ["raw", "href"] : ["href", "raw"];
    for (const link of links) {
      await page
        .getByTestId(`workspace-tab-agent_${session.agentId}`)
        .filter({ visible: true })
        .click();
      if (link === "raw") {
        await page.getByText("literal%20.md", { exact: true }).click();
        await expectFileTabOpen(page, "literal%20.md");
        await expect(
          visibleFilePane(page).getByText("Literal filename", { exact: true }),
        ).toBeVisible();
      } else {
        await page.getByRole("link", { name: "Decoded", exact: true }).first().click();
        await expectFileTabOpen(page, "literal .md");
        await expect(
          visibleFilePane(page).getByText("Decoded filename", { exact: true }),
        ).toBeVisible();
      }
    }
  } finally {
    await session.cleanup();
  }
}

async function verifyAbsolutePosixLinkTooltip(page: Page): Promise<void> {
  const workspace = await seedWorkspace({ repoPrefix: "file-link-tooltip-" });
  const filePath = path.join(workspace.repoPath, "src", "target.ts");
  try {
    const agent = await workspace.client.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Absolute file link tooltip",
      modeId: "load-test",
      model: "e2e-fast-stream",
      initialPrompt: "Show the file link",
      featureValues: { mockAssistantResponse: `[Open target](${filePath}:42-45)` },
    });
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    const workspaceRow = page.getByTestId(
      `sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`,
    );
    await expect(workspaceRow).toBeVisible({ timeout: 30_000 });
    await workspaceRow.click();
    await page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true }).click();

    const fileLink = page.getByRole("link", { name: "Open target" }).first();
    await expect(fileLink).toBeVisible({ timeout: 15_000 });
    await expect(fileLink).not.toHaveAttribute("title");
    await fileLink.hover();
    await expect(page.getByRole("tooltip")).toContainText("src/target.ts:42-45");
  } finally {
    await workspace.cleanup();
  }
}

async function verifyLineTargetAndSidePaneFocus(page: Page): Promise<void> {
  await page.addInitScript((settingsKey) => {
    localStorage.setItem(settingsKey, JSON.stringify({ openInSidePane: { explorerFiles: true } }));
  }, APP_SETTINGS_KEY);
  const target = "target.ts:42";
  const session = await seedAgentWithFileLink({
    target,
    fileName: "target.ts",
    content: Array.from(
      { length: 80 },
      (_, index) => `export const line${index + 1} = ${index + 1};`,
    ).join("\n"),
  });
  try {
    await page.setViewportSize({ width: 1900, height: 900 });
    await openAgentRoute(page, session);
    await openFileInWorkspace(page, "target.ts");
    await expect(
      page
        .locator('[data-testid^="workspace-pane-"]')
        .getByTestId("workspace-tabs-row")
        .filter({ visible: true }),
    ).toHaveCount(2);
    await page
      .getByTestId(`workspace-tab-agent_${session.agentId}`)
      .filter({ visible: true })
      .click();
    await visibleEditor(page).click();
    await page.keyboard.press("Alt+Shift+W");
    await expect(page.getByTestId("workspace-tab-file_target.ts")).not.toBeVisible();
    await expect(
      page.getByTestId(`workspace-tab-agent_${session.agentId}`).filter({ visible: true }),
    ).toBeVisible();

    const fileLink = page.getByText(target, { exact: true });
    await expect(fileLink).toBeVisible({ timeout: 15_000 });
    await fileLink.click();

    await expectFileTabOpen(page, "target.ts");
    await expect(page.getByTestId("file-source-editor")).toBeVisible();
    await expect(page.getByLabel("Line 42, column 1")).toBeVisible();
    await expect(
      page.getByTestId("file-source-editor").locator(".cm-line", { hasText: "line42 = 42" }),
    ).toBeVisible();

    await visibleEditor(page).click();
    await visibleEditor(page).press("ControlOrMeta+Home");
    await expect(page.getByLabel(/^Line 1, column \d+$/)).toBeVisible();

    await page
      .getByTestId(`workspace-tab-agent_${session.agentId}`)
      .filter({ visible: true })
      .click();
    await fileLink.click();
    await expect(page.getByLabel("Line 42, column 1")).toBeVisible();
  } finally {
    await session.cleanup();
  }
}

async function verifyHtmlLineTargetOpensAsSource(page: Page): Promise<void> {
  const target = "plan.html:2";
  const session = await seedAgentWithFileLink({
    target,
    fileName: "plan.html",
    content: [
      "<!doctype html>",
      "<h1>Review this source line</h1>",
      '<script>document.body.textContent = "This HTML executed";</script>',
    ].join("\n"),
  });
  try {
    await openAgentRoute(page, session);
    await page.getByText(target, { exact: true }).click();
    await expectFileTabOpen(page, "plan.html");
    await expect(page.getByTestId("file-source-editor")).toBeVisible();
    await expect(page.getByLabel("Line 2, column 1")).toBeVisible();
    await expect(page.getByTestId("file-html-preview")).toHaveCount(0);
  } finally {
    await session.cleanup();
  }
}

async function verifyChatLinkContextMenusAndReveal(page: Page): Promise<void> {
  await replyLink(page, "the report").click({ button: "right" });
  await expectMenuItems(page, [
    "Open file",
    "Open to the side",
    "Reveal in Files",
    "Download",
    "Copy path",
    "Copy relative path",
  ]);
  await dismissLinkMenu(page);

  await replyLink(page, "data folder").click({ button: "right" });
  await expectMenuItems(page, ["Reveal in Files", "Copy path", "Copy relative path"]);
  await dismissLinkMenu(page);

  await replyLink(page, "website").click({ button: "right" });
  await expectMenuItems(page, ["Open in default browser", "Copy link"]);
  await dismissLinkMenu(page);

  await replyLink(page, "gone.md").click({ button: "right" });
  await linkMenu(page).getByRole("menuitem", { name: "Download" }).click();
  await expect(page.getByTestId("assistant-file-link-not-found-toast")).toContainText("gone.md");

  const selectedTreeRow = page.locator('[data-testid^="file-explorer-row-"][aria-selected="true"]');
  await replyLink(page, "the report").click({ button: "right" });
  await linkMenu(page).getByRole("menuitem", { name: "Reveal in Files" }).click();
  await expect(selectedTreeRow).toContainText("report.csv");
  await expect(replyLink(page, "the report")).toBeVisible();

  await replyLink(page, "settings").click();
  const fileTab = page.getByTestId("workspace-tab-file_.config/nested/file-55.json").first();
  await expect(fileTab).toBeVisible();
  await fileTab.click({ button: "right" });
  const tabMenu = page.getByTestId("workspace-tab-context-file_.config/nested/file-55.json");
  await expect(tabMenu.getByRole("menuitem", { name: "Reveal in Files" })).toBeVisible();
  await expect(tabMenu.getByRole("menuitem", { name: "Copy relative path" })).toBeVisible();
  await tabMenu.getByRole("menuitem", { name: "Reveal in Files" }).click();
  await expect(selectedTreeRow).toContainText("file-55.json");
  await expect(selectedTreeRow).toBeInViewport();

  await page.getByTestId("file-explorer-tree-scroll").hover();
  await page.mouse.wheel(0, -100_000);
  await expect(selectedTreeRow).not.toBeInViewport();
  const commandCenter = await openCommandCenter(page);
  await commandCenter.getByTestId("command-center-input").fill("Reveal in Files");
  await commandCenterSection(commandCenter, "Reveal in Files").click();
  await expect(selectedTreeRow).toBeInViewport();
}

async function verifyUnifiedChatProtocolLinks(
  context: Parameters<Parameters<typeof test>[2]>[0]["context"],
  page: Page,
  agentId: string,
): Promise<void> {
  await page.getByTestId(`workspace-tab-agent_${agentId}`).filter({ visible: true }).click();
  const internalLink = replyLink(page, "general settings");
  await expect(internalLink).toBeVisible();
  await expect(internalLink).toHaveAttribute("href", "/settings/general");

  await internalLink.click({ button: "right" });
  await expectMenuItems(page, ["Open in Paseo", "Copy link"]);
  await dismissLinkMenu(page);

  const editorLink = replyLink(page, "editor link");
  await expect(editorLink).toBeVisible();
  await expect(editorLink).toHaveAttribute("href", "vscode://file/tmp/example.ts");
  await editorLink.click({ button: "right" });
  await expectMenuItems(page, ["Open in external app", "Copy link"]);
  await dismissLinkMenu(page);

  const assistantMessage = page.getByTestId("assistant-message");
  await expect(assistantMessage).toContainText("blocked pairing");
  await expect(assistantMessage).toContainText("blocked script");
  await expect(replyLink(page, "blocked pairing")).toHaveCount(0);
  await expect(replyLink(page, "blocked script")).toHaveCount(0);

  const popupPromise = context.waitForEvent("page");
  await internalLink.click({ button: "middle" });
  const popup = await popupPromise;
  try {
    await expect(popup).toHaveURL(/\/settings\/general$/);
  } finally {
    await popup.close();
  }

  const pagesBeforeClick = context.pages().length;
  await internalLink.click();
  await expect(page).toHaveURL(/\/settings\/general$/);
  expect(context.pages().length).toBe(pagesBeforeClick);
}

test.describe("Assistant file links, line targets, and context menus", () => {
  test("downloads an assistant-linked binary outside the workspace", async ({ page }, testInfo) => {
    const outsidePath = testInfo.outputPath("outside.bin");
    const outsideBytes = Buffer.from([0, 1, 128, 255]);
    await writeFile(outsidePath, outsideBytes);
    await verifyOutsideBinaryLinkDownload(page, testInfo, outsidePath, outsideBytes);
  });

  test("opens screenshots, missing notices, Korean, non-ASCII, and line links", async ({
    page,
  }) => {
    await verifyMixedAssistantMarkdownFileLinks(page);
  });

  for (const order of ["raw-first", "href-first"] as const) {
    test(`opens literal and encoded percent filenames independently (${order})`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await verifyPercentEncodedFileLinks(page, order);
    });
  }

  test("shows relative path tooltip on absolute POSIX file links on hover", async ({ page }) => {
    test.setTimeout(90_000);
    await verifyAbsolutePosixLinkTooltip(page);
  });

  test("opens an HTML line target as source", async ({ page }) => {
    test.setTimeout(90_000);
    await verifyHtmlLineTargetOpensAsSource(page);
  });

  test("opens an assistant file link at its referenced line and focuses side-pane editor", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await verifyLineTargetAndSidePaneFocus(page);
  });

  test("chat links and file tabs offer context menus, reveal files in Files, and route internal/external/blocked URLs", async ({
    context,
    page,
  }, testInfo) => {
    testInfo.setTimeout(180_000);
    const reply = [
      "Read [the report](data/report.csv), the [settings](.config/nested/file-55.json),",
      "the [data folder](data) or the [website](https://example.test/docs).",
      "Nothing is at gone.md.",
      "Open [general settings](paseo://settings/general),",
      "[editor link](vscode://file/tmp/example.ts),",
      "[blocked pairing](paseo://pair#offer=secret),",
      "or [blocked script](javascript:alert(1)).",
    ].join(" ");
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "file-link-menu-",
      title: "File link actions",
      initialPrompt: "Show the links",
      featureValues: { mockAssistantResponse: reply },
    });

    try {
      await mkdir(path.join(agent.cwd, "data"), { recursive: true });
      await writeFile(path.join(agent.cwd, "data/report.csv"), "name,total\nalpha,1\n");
      await mkdir(path.join(agent.cwd, ".config/nested"), { recursive: true });
      await Promise.all(
        Array.from({ length: 60 }, (_, index) =>
          writeFile(
            path.join(agent.cwd, `.config/nested/file-${String(index).padStart(2, "0")}.json`),
            "{}\n",
          ),
        ),
      );
      await agent.client.waitForFinish(agent.agentId, 30_000);

      await page.addInitScript(() => {
        localStorage.setItem(
          "panel-state",
          JSON.stringify({ state: { explorerShowHiddenFiles: false }, version: 0 }),
        );
      });
      await openAgentRoute(page, agent);

      await test.step("file, folder, web, missing link menus and Reveal in Files", () =>
        verifyChatLinkContextMenusAndReveal(page));
      await test.step("classifies internal, custom-scheme, and blocked URLs on web", () =>
        verifyUnifiedChatProtocolLinks(context, page, agent.agentId));
    } finally {
      await agent.cleanup();
    }
  });
});
