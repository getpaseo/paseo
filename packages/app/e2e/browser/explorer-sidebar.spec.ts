import type { TestInfo } from "@playwright/test";
import { seedMockAgentWorkspace, openAgentRoute } from "../support/helpers/mock-agent";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openFileFromExplorer } from "../support/helpers/file-explorer";
import { waitForWorkspaceInReplicaCache } from "../support/helpers/replica-cache-storage";
import { openSettingsSection, clickSettingsBackToWorkspace } from "../support/helpers/settings";
import { expect, test } from "../support/fixtures";
import {
  gotoWorkspace,
  pressNewTabShortcut,
  expectTabTitleFits,
} from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";
import {
  ensureExplorerSidebar,
  openFilesPanel,
  resizeExplorerSidebarBy,
  waitForWorkspaceTabsVisible,
  dragTabIntoExplorer,
} from "../support/helpers/workspace-tabs";

function renderedWidth(element: Element): number {
  return element.getBoundingClientRect().width;
}

function explorerSidebar(page: Parameters<typeof ensureExplorerSidebar>[0]) {
  return page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
}

const LAYOUT_VIEWPORTS = {
  compact: { width: 390, height: 844 },
  wide: { width: 1280, height: 900 },
};

// The previous layout stays on screen for a few renders after the resize. Wait for the shell to
// switch so the next step reads the layout it resized to.
async function resizeToLayout(
  page: Parameters<typeof ensureExplorerSidebar>[0],
  layout: keyof typeof LAYOUT_VIEWPORTS,
) {
  await page.setViewportSize(LAYOUT_VIEWPORTS[layout]);
  await expect(page.getByTestId(`${layout}-shell`)).toBeVisible();
}

async function expectExplorerActiveTabForeground(
  page: Parameters<typeof ensureExplorerSidebar>[0],
) {
  await openFilesPanel(page);
  const main = page.getByTestId("workspace-pane-main");
  await main.hover();
  const activeMainLabel = main
    .getByTestId("workspace-tabs-row")
    .locator('[aria-selected="true"]')
    .getByText("New tab", { exact: true });
  const foreground = await activeMainLabel.evaluate((element) => getComputedStyle(element).color);
  const activeFiles = explorerSidebar(page).getByRole("button", {
    name: "Browse workspace files",
    exact: true,
  });
  await expect(activeFiles).toHaveAttribute("aria-selected", "true");
  await expect(activeFiles.getByText("Files", { exact: true })).toHaveCSS("color", foreground);
}

type ExplorerPage = Parameters<typeof ensureExplorerSidebar>[0];

async function readSidebarPreferences(page: ExplorerPage) {
  return page.evaluate(() => ({
    panel: JSON.parse(localStorage.getItem("panel-state")!)?.state ?? null,
    explorerWidths: JSON.parse(localStorage.getItem("workspace-layout-state")!).state
      .explorerSidebarWidthByWorkspace,
  }));
}

async function pressWorkspaceShortcut(page: ExplorerPage, key: string) {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+${key}`);
}

interface ExplorerCaptureInput {
  page: ExplorerPage;
  testInfo: TestInfo;
  name: string;
}
async function captureExplorerPriority({ page, testInfo, name }: ExplorerCaptureInput) {
  await testInfo.attach(name, {
    body: await page.screenshot({ path: testInfo.outputPath(`${name}.png`) }),
    contentType: "image/png",
  });
}

async function expectNarrowExplorerLayouts(page: ExplorerPage, testInfo: TestInfo) {
  for (const width of [600, 639, 640, 960, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByTestId("sidebar-footer")).toBeHidden();
    const explorerWidth = width < 640 ? 240 : Math.min(320, width - 400);
    await expect.poll(() => explorerSidebar(page).evaluate(renderedWidth)).toBe(explorerWidth);
    await expect
      .poll(() => page.getByTestId("workspace-pane-main").evaluate(renderedWidth))
      .toBe(width - explorerWidth);
    await captureExplorerPriority({ page, testInfo, name: `explorer-priority-${width}` });
  }
}

async function expectResizedExplorerYields(page: ExplorerPage) {
  for (const width of [1040, 1079]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByTestId("sidebar-footer")).toBeHidden();
    await expect.poll(() => explorerSidebar(page).evaluate(renderedWidth)).toBe(360);
  }
}

test.describe("Explorer sidebar", () => {
  test("yields navigation on narrow tablets and restores it without changing saved widths", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const workspace = await seedWorkspace({ repoPrefix: "explorer-tablet-priority-" });
    try {
      await page.setViewportSize({ width: 1040, height: 900 });
      await gotoWorkspace(page, workspace.workspaceId);
      await ensureExplorerSidebar(page);
      const navigation = page.getByTestId("sidebar-footer");
      await expect(navigation).toBeVisible();
      await pressWorkspaceShortcut(page, "b");
      await expect(navigation).toBeHidden();
      await pressWorkspaceShortcut(page, "b");
      await expect(navigation).toBeVisible();
      const navigationWidth = await navigation.evaluate(renderedWidth);
      const before = await readSidebarPreferences(page);
      await expectNarrowExplorerLayouts(page, testInfo);
      await page.getByTestId("workspace-explorer-toggle").first().click();
      await expect(navigation).toBeVisible();
      await expect.poll(() => navigation.evaluate(renderedWidth)).toBe(navigationWidth);
      await ensureExplorerSidebar(page);
      await expect(navigation).toBeHidden();

      await pressWorkspaceShortcut(page, "n");
      await expect(navigation).toBeVisible();
      await gotoWorkspace(page, workspace.workspaceId);
      await ensureExplorerSidebar(page);
      await expect(navigation).toBeHidden();

      await pressWorkspaceShortcut(page, "Comma");
      await expect(page.getByRole("navigation", { name: "Settings" })).toBeVisible();
      await expect(navigation).toBeHidden();
      await page.setViewportSize({ width: 1040, height: 900 });
      await expect(navigation).toBeHidden();
      await gotoWorkspace(page, workspace.workspaceId);
      await expect(explorerSidebar(page)).toBeVisible();
      await expect(navigation).toBeVisible();
      await expect.poll(() => explorerSidebar(page).evaluate(renderedWidth)).toBe(320);
      await pressWorkspaceShortcut(page, "Shift+F");
      await expect(page.getByRole("button", { name: "Exit focus mode" })).toBeVisible();
      await expect(navigation).toBeHidden();
      await expect(explorerSidebar(page)).toHaveCount(0);
      await page.getByRole("button", { name: "Exit focus mode" }).click();
      await expect(navigation).toBeVisible();
      await expect(explorerSidebar(page)).toBeVisible();
      const after = await readSidebarPreferences(page);
      expect(after.panel.sidebarWidth).toBe(before.panel.sidebarWidth);
      expect(after.panel.desktop).toEqual(before.panel.desktop);
      expect(after.explorerWidths).toEqual(before.explorerWidths);
      await captureExplorerPriority({ page, testInfo, name: "explorer-priority-1040" });
    } finally {
      await workspace.cleanup();
    }
  });

  test("yields navigation until a resized Explorer fits and ignores an inactive workspace", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const workspace = await seedWorkspace({ repoPrefix: "explorer-resized-priority-" });
    const other = await seedWorkspace({ repoPrefix: "explorer-inactive-priority-" });
    try {
      await page.setViewportSize({ width: 1000, height: 900 });
      await gotoWorkspace(page, workspace.workspaceId);
      const explorer = await ensureExplorerSidebar(page);
      await resizeExplorerSidebarBy({ page, deltaWidth: 40 });
      await expect.poll(() => explorer.evaluate(renderedWidth)).toBe(360);
      const savedWidths = (await readSidebarPreferences(page)).explorerWidths;
      await expectResizedExplorerYields(page);
      await gotoWorkspace(page, other.workspaceId);
      await expect(explorerSidebar(page)).toHaveCount(0);
      await expect(page.getByTestId("sidebar-footer")).toBeVisible();
      await gotoWorkspace(page, workspace.workspaceId);
      await expect(page.getByTestId("sidebar-footer")).toBeHidden();
      await page.setViewportSize({ width: 1080, height: 900 });
      await expect(page.getByTestId("sidebar-footer")).toBeVisible();
      await expect.poll(() => explorerSidebar(page).evaluate(renderedWidth)).toBe(360);
      const restoredWidths = (await readSidebarPreferences(page)).explorerWidths;
      expect(restoredWidths).toEqual(savedWidths);
      await captureExplorerPriority({ page, testInfo, name: "explorer-priority-resized-1080" });
    } finally {
      await other.cleanup();
      await workspace.cleanup();
    }
  });

  test("restores Explorer on a narrow workspace reload without pinning navigation", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-cold-restore-" });
    try {
      await page.setViewportSize({ width: 698, height: 900 });
      await gotoWorkspace(page, workspace.workspaceId);
      await ensureExplorerSidebar(page);
      const before = await readSidebarPreferences(page);
      await page.reload();
      await waitForWorkspaceTabsVisible(page);
      await expect(page.getByTestId("sidebar-footer")).toBeHidden();
      await expect(explorerSidebar(page)).toBeVisible();
      await expect
        .poll(() => page.getByTestId("workspace-pane-main").evaluate(renderedWidth))
        .toBe(400);
      expect(await readSidebarPreferences(page)).toEqual(before);
    } finally {
      await workspace.cleanup();
    }
  });

  test("starts with Files and Changes, switches views, and toggles without changing main", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-sidebar-defaults-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      const mainTabsBefore = await page
        .getByTestId("workspace-pane-main")
        .locator('[data-testid^="workspace-tab-"]')
        .count();

      const explorer = await ensureExplorerSidebar(page);
      await expect(explorer.getByTestId("workspace-tab-files")).toBeVisible();
      await expect(explorer.getByTestId("workspace-tab-changes_tree")).toBeVisible();
      await expect(explorer.getByTestId("workspace-new-tab-button")).toHaveCount(1);

      await expectExplorerActiveTabForeground(page);
      await expect(explorer.getByTestId("file-explorer-tree-scroll")).toBeVisible();

      await explorer.getByTestId("workspace-tab-changes_tree").click();
      await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible();

      await page.getByTestId("workspace-explorer-toggle").first().click();
      await expect(explorerSidebar(page)).toHaveCount(0);
      await expect(
        page.getByTestId("workspace-pane-main").locator('[data-testid^="workspace-tab-"]'),
      ).toHaveCount(mainTabsBefore);
    } finally {
      await workspace.cleanup();
    }
  });
});

async function launchExplorerPanel(
  page: Parameters<typeof ensureExplorerSidebar>[0],
  name: string,
) {
  const explorer = explorerSidebar(page);
  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: new RegExp(`^${name}`) }).click();
  await explorer.getByRole("button", { name: "New tab", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: new RegExp(`^${name}`) })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

async function closeExplorerFilesFromContextMenu(
  page: Parameters<typeof ensureExplorerSidebar>[0],
) {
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

async function expectWorkspaceCloseOnHover(page: Parameters<typeof ensureExplorerSidebar>[0]) {
  const main = page.getByTestId("workspace-pane-main");
  const tab = main.locator('[data-testid^="workspace-tab-"][aria-selected="true"]');
  const close = main.getByRole("button", { name: "Close", exact: true });
  await explorerSidebar(page).hover();
  await expect(close.locator("..")).toHaveCSS("opacity", "0");
  await tab.hover();
  await expect(close.locator("..")).toHaveCSS("opacity", "1");
}

async function closeOtherExplorerTabs(page: Parameters<typeof ensureExplorerSidebar>[0]) {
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

test("Explorer keeps Files and Changes close actions in the context menu", async ({
  page,
}, testInfo) => {
  const workspace = await seedWorkspace({ repoPrefix: "explorer-shared-tabs-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);
    const main = page.getByTestId("workspace-pane-main");
    const mainTabsBefore = await main.getByTestId("workspace-tabs-row").getByRole("button").count();
    const explorer = await ensureExplorerSidebar(page);
    await expectTabTitleFits(page, "Files", { min: 64, max: 90 });

    await test.step("Explorer's + menu excludes Agent and terminal profiles", async () => {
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
    });

    await test.step("Files and Changes omit X, and + restores Files after context-menu close", async () => {
      await expectWorkspaceCloseOnHover(page);
      await closeExplorerFilesFromContextMenu(page);
      await launchExplorerPanel(page, "Files");
      await expect(
        explorer.getByRole("button", { name: "Browse workspace files", exact: true }),
      ).toBeVisible();
      await expect(explorer.getByTestId("file-explorer-tree-scroll")).toBeVisible();
    });

    await test.step("standard bulk-close menus affect only Explorer tabs", async () => {
      await closeOtherExplorerTabs(page);
      await expect(explorer.getByTestId("workspace-tab-changes_tree")).toHaveCount(0);
      await expect(explorer.getByTestId("workspace-tab-files")).toBeVisible();
      await expect(main.getByTestId("workspace-tabs-row").getByRole("button")).toHaveCount(
        mainTabsBefore,
      );
      await launchExplorerPanel(page, "Changes");
      await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible();
    });

    await test.step("Cmd+T still belongs to the focused workspace pane", async () => {
      await pressNewTabShortcut(page);
      await expect(
        main.getByTestId("workspace-new-tab-panel").filter({ visible: true }),
      ).toBeVisible();
      await expect(explorer.getByTestId("workspace-new-tab-panel")).toHaveCount(0);
    });

    await testInfo.attach("shared-explorer-tabs", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  } finally {
    await workspace.cleanup();
  }
});

test("moves agents into Explorer and keeps the shared Agent launcher available", async ({
  page,
}, testInfo) => {
  const workspace = await seedWorkspace({ repoPrefix: "explorer-agent-drag-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    const explorer = await ensureExplorerSidebar(page);
    const agent = await workspace.client.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Dragged agent",
      modeId: "load-test",
      model: "ten-second-stream",
    });
    const main = page.getByTestId("workspace-pane-main");
    await expect(main.getByTestId(`workspace-tab-agent_${agent.id}`)).toBeVisible();
    await dragTabIntoExplorer(page, `agent_${agent.id}`);
    await expect(explorer.getByTestId(`workspace-tab-agent_${agent.id}`)).toBeVisible();
    await expect(main.getByTestId(`workspace-tab-agent_${agent.id}`)).toHaveCount(0);
    await explorer.getByRole("button", { name: "New tab", exact: true }).click();
    const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /^Agent/ })).toHaveCount(1);
    await page.keyboard.press("Escape");
    await testInfo.attach("agent-in-explorer", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  } finally {
    await workspace.cleanup();
  }
});

test("tablet prototype keeps Explorer tabs when resizing down to a phone", async ({
  page,
}, testInfo) => {
  const workspace = await seedWorkspace({ repoPrefix: "tablet-explorer-" });
  try {
    await page.setViewportSize({ width: 951, height: 669 });
    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);
    await ensureExplorerSidebar(page);
    await expect(
      explorerSidebar(page).getByRole("button", { name: "Browse workspace files", exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("tablet-951.png") });
    await openExplorerAgentDraft(page);
    await page.screenshot({ path: testInfo.outputPath("tablet-agent-draft.png") });
    await resizeToLayout(page, "compact");
    await revealPhoneExplorer(page);
    await expect(
      explorerSidebar(page).getByRole("button", { name: "New tab", exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("phone-shared-explorer.png") });
  } finally {
    await workspace.cleanup();
  }
});

async function openExplorerAgentDraft(page: Parameters<typeof ensureExplorerSidebar>[0]) {
  await explorerSidebar(page).getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Agent/ }).click();
  await expect(explorerSidebar(page).getByRole("textbox").first()).toBeVisible();
}

async function revealPhoneExplorer(page: Parameters<typeof ensureExplorerSidebar>[0]) {
  await page.getByRole("button", { name: "Open Explorer sidebar", exact: true }).click();
  await expect(explorerSidebar(page)).toBeVisible();
  await expect(
    explorerSidebar(page).getByRole("button", { name: "Close Explorer sidebar", exact: true }),
  ).toBeInViewport({ ratio: 1 });
}

async function cycleWorkspaceTheme(page: Parameters<typeof ensureExplorerSidebar>[0]) {
  await pressWorkspaceShortcut(page, "Alt+t");
}

test("retains the Explorer host through appearance changes and folding", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "explorer-lifetime-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    const explorer = await ensureExplorerSidebar(page);
    await openFilesPanel(page);
    const host = await explorer.elementHandle();
    if (!host) throw new Error("Explorer must be mounted before changing appearance");
    const previousColor = await explorer.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    await cycleWorkspaceTheme(page);
    await expect
      .poll(() => explorer.evaluate((element) => getComputedStyle(element).backgroundColor))
      .not.toBe(previousColor);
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

async function reorderCompactExplorerTabs(page: Parameters<typeof ensureExplorerSidebar>[0]) {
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
    .poll(async () => {
      const afterFiles = await files.boundingBox();
      const afterChanges = await changes.boundingBox();
      return Boolean(afterFiles && afterChanges && afterChanges.x < afterFiles.x);
    })
    .toBe(true);
}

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
    await cycleWorkspaceTheme(page);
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
  const attaches: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framesent", (frame) => {
      const parsed = parseWsJsonFrame<{
        message?: { type?: unknown; terminalId?: string };
      }>(frame.payload);
      const message = parsed?.message;
      if (message?.type === "subscribe_terminal_request" && typeof message.terminalId === "string")
        attaches.push(message.terminalId);
    }),
  );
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
    await expect(composer).toHaveValue("Unsubmitted Explorer draft");
    const previousColor = await paragraph.evaluate((node) => getComputedStyle(node).color);
    await cycleWorkspaceTheme(page);
    await expect
      .poll(() => paragraph.evaluate((node) => getComputedStyle(node).color))
      .not.toBe(previousColor);
    await explorer.getByRole("button", { name: "New tab", exact: true }).click();
    await page
      .getByRole("menuitem", { name: /^Terminal/ })
      .first()
      .click();
    const terminal = explorer.getByTestId("terminal-surface");
    await expect(terminal).toBeVisible();
    await expect.poll(() => attaches.length).toBe(1);
    const terminalNode = await terminal.elementHandle();
    await page.getByTestId("workspace-explorer-toggle").first().click();
    await ensureExplorerSidebar(page);
    await resizeToLayout(page, "compact");
    await ensureExplorerSidebar(page);
    await resizeToLayout(page, "wide");
    await cycleWorkspaceTheme(page);
    expect(await terminalNode!.evaluate((node) => node.isConnected)).toBe(true);
    expect(attaches).toHaveLength(1);
    await explorer.getByTestId(`workspace-tab-agent_${workspace.agentId}`).click();
    expect(await composerNode!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(composer).toHaveValue("Unsubmitted Explorer draft");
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

async function toggleCommentInMainEditor(page: Parameters<typeof ensureExplorerSidebar>[0]) {
  const editor = page.getByLabel("Source editor for comment.cs").getByRole("textbox");
  await expect(editor).toBeVisible();
  await editor.press(process.platform === "darwin" ? "Meta+Slash" : "Control+Slash");
  await expect(editor).toHaveText("// public class Example {}");
}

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

async function restoreHostConnection(gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>) {
  gate.holdNextServerMessage("status");
  gate.restore();
  await gate.waitForHeldServerMessage("status");
  gate.releaseHeldServerMessage("status");
}

test("loads Files and file filter automatically once the host connects after launch or disconnect", async ({
  page,
  withWorkspace,
}) => {
  const gate = await installDaemonWebSocketGate(page);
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
