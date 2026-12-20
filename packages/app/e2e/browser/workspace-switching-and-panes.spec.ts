import type { Locator, Page } from "@playwright/test";
import { buildHostAgentDetailRoute, buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { createIdleAgent, openWorkspaceWithAgents } from "../support/helpers/archive-tab";
import { openCommandCenter } from "../support/helpers/command-center";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { expectComposerVisible } from "../support/helpers/composer";
import {
  clickNewChat,
  clickNewTerminal,
  gotoWorkspace,
  openNewTabMenuWithShortcut,
  terminalSurfaceLocator,
} from "../support/helpers/launcher";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { withInstalledDirectoryPlugins } from "../support/helpers/plugin-fixture";
import { renameModalInput } from "../support/helpers/rename";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { clickSettingsBackToWorkspace, openCompactSettings } from "../support/helpers/settings";
import { revealSidebarProjectWorkspaces } from "../support/helpers/sidebar";
import { expectTerminalSurfaceVisible } from "../support/helpers/terminal-perf";
import {
  clickFirstTerminalTab,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import {
  expectSidebarWorkspaceSelected,
  switchWorkspaceViaSidebar,
} from "../support/helpers/workspace-ui";

const modifier = process.platform === "darwin" ? "Meta" : "Control";

// Workspace switching

async function expectOpenWorkspace(page: Page, workspaceId: string): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/workspace/${workspaceId}$`));
  await expectSidebarWorkspaceSelected({ page, serverId: getServerId(), workspaceId });
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  await switchWorkspaceViaSidebar({ page, serverId: getServerId(), workspaceId });
}

function numberedWorkspaceRows(page: Page): Locator {
  return page.getByRole("button", { name: /^Workspace \d{2}$/ });
}

async function readVisibleWorkspaceOrder(page: Page): Promise<string[]> {
  const rows = numberedWorkspaceRows(page);
  await expect(rows).toHaveCount(12);
  return rows.evaluateAll(
    (elements, prefix) =>
      elements.map((element) => element.getAttribute("data-testid")!.slice(prefix.length)),
    `sidebar-workspace-row-${getServerId()}:`,
  );
}

async function holdSwitcherOpen(page: Page): Promise<Locator> {
  await page.keyboard.down("Alt");
  await page.keyboard.press("Backquote");
  const hud = page.getByTestId("workspace-switcher-hud");
  await expect(hud).toBeVisible();
  return hud;
}

async function openStickySwitcher(page: Page): Promise<Locator> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill("Switch recent workspace");
  await page.keyboard.press("Enter");
  const hud = page.getByTestId("workspace-switcher-hud");
  await expect(hud).toBeVisible();
  return hud;
}

function switcherRow(hud: Locator, workspaceId: string): Locator {
  return hud.getByTestId(`workspace-switcher-row-${getServerId()}:${workspaceId}`);
}

async function readSwitcherRowIds(page: Page): Promise<string[]> {
  return page
    .getByTestId("workspace-switcher-list")
    .getByRole("menuitem")
    .evaluateAll(
      (elements, prefix) =>
        elements.map((element) => (element.getAttribute("data-testid") ?? "").slice(prefix.length)),
      `workspace-switcher-row-${getServerId()}:`,
    );
}

/** The row is highlighted and announced as the HUD's active descendant, without taking focus. */
async function expectHighlightedRow(hud: Locator, row: Locator): Promise<void> {
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(row).toHaveAttribute("tabindex", "-1");
  await expect(hud).toBeFocused();
  await expect(hud).toHaveAttribute("aria-activedescendant", (await row.getAttribute("id"))!);
}

const RECENT_SCREEN_PLUGIN_ID = "recent-screen-e2e";

const RECENT_SCREEN_PLUGIN_SOURCE = `import { useCallback } from "react";
import { Text } from "react-native";
import { SidebarRow } from "@getpaseo/plugin/client/ui";

function Inbox() {
  return <Text testID="recent-screen-body">Inbox body</Text>;
}

function InboxItem({ currentScreen, openScreen }) {
  const open = useCallback(() => openScreen({ screenId: "inbox" }), [openScreen]);
  return <SidebarRow icon="Inbox" active={currentScreen?.screenId === "inbox"} onPress={open} />;
}

export default function contribute(plugin) {
  const removeScreen = plugin.addScreen({ id: "inbox", title: "Inbox", icon: "Inbox", Component: Inbox });
  const removeItem = plugin.addSidebarHeaderItem({ id: "inbox", title: "Inbox", Component: InboxItem });
  return () => {
    removeItem();
    removeScreen();
  };
}`;

function switcherScreenRowTestId(screenId: string): string {
  return `workspace-switcher-row-screen:${getServerId()}:${RECENT_SCREEN_PLUGIN_ID}:${screenId}`;
}

async function expectOpenInboxScreen(page: Page): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/plugin/${RECENT_SCREEN_PLUGIN_ID}/surface/inbox$`));
  await expect(page.getByTestId("recent-screen-body")).toBeVisible();
}

async function runRecentScreenJourney(
  page: Page,
  { alpha, beta }: { alpha: string; beta: string },
): Promise<void> {
  const hudRoot = page.getByTestId("workspace-switcher-hud");
  await page.setViewportSize({ width: 1440, height: 960 });
  await gotoAppShell(page);
  await approveClientPluginsInUi(page, [RECENT_SCREEN_PLUGIN_ID]);
  for (const workspaceId of [alpha, beta]) {
    await selectWorkspace(page, workspaceId);
  }
  await page.getByRole("button", { name: "Inbox", exact: true }).click();
  await expectOpenInboxScreen(page);

  await test.step("a quick tap on the screen returns to the last workspace", async () => {
    await page.keyboard.press("Alt+Backquote");
    await expectOpenWorkspace(page, beta);
    await expect(hudRoot).toHaveCount(0);
  });

  await test.step("the screen is listed by its title and icon, and reopens", async () => {
    const hud = await holdSwitcherOpen(page);
    try {
      const rows = page.getByTestId("workspace-switcher-list").getByRole("menuitem");
      await expect(rows).toHaveCount(3);
      const screenRow = hud.getByTestId(switcherScreenRowTestId("inbox"));
      await expect(rows.nth(1)).toHaveAttribute("data-testid", switcherScreenRowTestId("inbox"));
      await expect(screenRow).toContainText("Inbox");
      await expect(screenRow.getByTestId("workspace-switcher-screen-icon")).toBeVisible();
      await expectHighlightedRow(hud, screenRow);
    } finally {
      await page.keyboard.up("Alt");
    }
    await expect(hudRoot).toHaveCount(0);
    await expectOpenInboxScreen(page);
  });

  await test.step("from the screen, the list leads with the screen", async () => {
    const hud = await holdSwitcherOpen(page);
    try {
      await expect(
        page.getByTestId("workspace-switcher-list").getByRole("menuitem").first(),
      ).toHaveAttribute("data-testid", switcherScreenRowTestId("inbox"));
      await expectHighlightedRow(hud, switcherRow(hud, beta));
      await page.keyboard.press("Tab");
      await expectHighlightedRow(hud, switcherRow(hud, alpha));
    } finally {
      await page.keyboard.up("Alt");
    }
    await expectOpenWorkspace(page, alpha);
  });
}

// Focus mode

function exitFocusModeButton(page: Page): Locator {
  return page.getByRole("button", { name: "Exit focus mode" });
}

async function pressFocusModeShortcut(page: Page): Promise<void> {
  await page.keyboard.press(`${modifier}+Shift+F`);
}

async function pressSettingsShortcut(page: Page): Promise<void> {
  await page.keyboard.press(`${modifier}+Comma`);
}

async function pressRightSidebarShortcut(page: Page): Promise<void> {
  await page.keyboard.press(`${modifier}+E`);
}

async function blurActiveElement(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

async function enterFocusMode(page: Page): Promise<void> {
  await blurActiveElement(page);
  await pressFocusModeShortcut(page);
  await expect(exitFocusModeButton(page)).toBeVisible();
}

async function exitFocusModeFromCompactHeader(page: Page): Promise<void> {
  await page.setViewportSize({ width: 400, height: 844 });
  await page.getByTestId("workspace-header-menu-trigger").click();
  await page.getByRole("menuitem", { name: "Exit focus mode", exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 900 });
}

// Split panes

function visible(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true });
}

function panes(page: Page): Locator {
  return page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true });
}

function splitDividers(page: Page): Locator {
  return visible(page, "workspace-split-resize-handle");
}

async function splitPane(page: Page, split: "Split pane right" | "Split pane down"): Promise<void> {
  await runWorkspaceActionFromCommandCenter(page, split);
  await expect(splitDividers(page)).toHaveCount(1);
  await expect(panes(page)).toHaveCount(2);
}

async function expectOneSharedWorkspaceHeader(page: Page): Promise<void> {
  await expect(visible(page, "workspace-header-title")).toHaveCount(1);
  await expect(visible(page, "workspace-header-menu-trigger")).toHaveCount(1);
  await expect(panes(page).getByTestId("workspace-header-title")).toHaveCount(0);
  await expect(panes(page).getByTestId("workspace-header-menu-trigger")).toHaveCount(0);
}

/** The tab counter belongs to the single-pane layout: split panes always show their rails. */
async function expectPanesKeepTabRails(page: Page): Promise<void> {
  for (const pane of await panes(page).all()) {
    await expect(pane.getByTestId("workspace-tabs-row")).toBeVisible();
  }
  await expect(visible(page, "workspace-tab-switcher-trigger")).toHaveCount(0);
}

async function expectTabStripScrollable(pane: Locator, scrollable: boolean): Promise<void> {
  await expect
    .poll(() =>
      pane
        .getByTestId("workspace-tabs-scroll")
        .evaluate((element) => element.scrollWidth > element.clientWidth),
    )
    .toBe(scrollable);
}

// Pane mounting

async function captureRenderedNode(locator: Locator) {
  await expect(locator).toBeVisible({ timeout: 30_000 });
  const node = await locator.elementHandle();
  if (!node) {
    throw new Error("Expected rendered node");
  }
  return node;
}

type RenderedNode = Awaited<ReturnType<typeof captureRenderedNode>>;

async function expectSameRenderedNode(original: RenderedNode, locator: Locator): Promise<void> {
  const current = await captureRenderedNode(locator);
  await expect(original.evaluate((node, candidate) => node === candidate, current)).resolves.toBe(
    true,
  );
}

function isRenderedNodeConnected(node: RenderedNode): Promise<boolean> {
  return node.evaluate((candidate) => candidate.isConnected);
}

async function expectNodeConnected(node: RenderedNode): Promise<void> {
  expect(await isRenderedNodeConnected(node)).toBe(true);
}

function visibleComposer(page: Page): Locator {
  return page.getByTestId("message-input-root").filter({ visible: true }).first();
}

test.describe("Switching between workspaces", () => {
  test("previous and next traverse every visible workspace while digit shortcuts stop at nine", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const project = await seedWorkspace({
      repoPrefix: "relative-navigation-",
      title: "Workspace 01",
    });
    try {
      for (let index = 2; index <= 12; index += 1) {
        const created = await project.client.createWorkspace({
          source: { kind: "directory", path: project.repoPath },
          title: `Workspace ${String(index).padStart(2, "0")}`,
        });
        expect(created.error).toBeNull();
      }
      await page.setViewportSize({ width: 1440, height: 1100 });
      await gotoAppShell(page);
      await revealSidebarProjectWorkspaces(page, project.projectKey);
      const order = await readVisibleWorkspaceOrder(page);
      const rows = numberedWorkspaceRows(page);
      const row = (workspaceId: string) =>
        page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);

      await test.step("next crosses the ninth workspace and previous returns to it", async () => {
        await selectWorkspace(page, order[8]);
        await page.keyboard.press("Alt+]");
        await expectOpenWorkspace(page, order[9]);
        await page.keyboard.press("Alt+[");
        await expectOpenWorkspace(page, order[8]);
      });

      await test.step("wrapping uses the true first and last visible workspace", async () => {
        await selectWorkspace(page, order[0]);
        await page.keyboard.press("Alt+[");
        await expectOpenWorkspace(page, order[11]);
        await page.keyboard.press("Alt+]");
        await expectOpenWorkspace(page, order[0]);
      });

      await test.step("the ninth digit shortcut selects the ninth workspace", async () => {
        await page.keyboard.press("Alt+9");
        await expectOpenWorkspace(page, order[8]);
      });

      await test.step("a collapsed group keeps shortcut targets selected without expanding", async () => {
        await page.getByLabel("Show less", { exact: true }).click();
        await expect(rows).toHaveCount(8);
        await expectOpenWorkspace(page, order[8]);
        await selectWorkspace(page, order[0]);
        await expect(rows).toHaveCount(7);
        await page.keyboard.press("Alt+9");
        await expectOpenWorkspace(page, order[8]);
        await expect(rows).toHaveCount(8);
        await page.keyboard.press("Alt+]");
        await expectOpenWorkspace(page, order[9]);
        await expect(rows).toHaveCount(8);
        await expect(row(order[8])).toHaveCount(0);
        // Twelve workspaces: seven in order, the open one leading, four behind the link.
        await expect(page.getByLabel("Show 4 more", { exact: true })).toBeVisible();
      });
    } finally {
      await project.cleanup();
    }
  });

  test("the switcher follows visit order with tap, hold, Escape, digits, and Command Center", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const project = await seedWorkspace({ repoPrefix: "workspace-switcher-", title: "Alpha" });

    try {
      const addWorkspace = async (title: string): Promise<string> => {
        const created = await project.client.createWorkspace({
          source: { kind: "directory", path: project.repoPath },
          title,
        });
        expect(created.error).toBeNull();
        return created.workspace!.id;
      };
      const alpha = project.workspaceId;
      const beta = await addWorkspace("Beta");
      const gamma = await addWorkspace("Gamma");
      const delta = await addWorkspace("Delta");
      const hudRoot = page.getByTestId("workspace-switcher-hud");

      await page.setViewportSize({ width: 1440, height: 960 });
      await gotoAppShell(page);

      // Establish visit-order MRU: Delta -> Gamma -> Beta -> Alpha.
      for (const workspaceId of [alpha, beta, gamma, delta]) {
        await selectWorkspace(page, workspaceId);
      }

      await test.step("quick tap-release ping-pongs between the two most recent workspaces", async () => {
        await page.keyboard.press("Alt+Backquote");
        await expectOpenWorkspace(page, gamma);
        await expect(hudRoot).toHaveCount(0);
        await page.keyboard.press("Alt+Backquote");
        await expectOpenWorkspace(page, delta);
      });

      await test.step("holding the modifier cycles without eager switching and commits on release", async () => {
        const hud = await holdSwitcherOpen(page);
        try {
          // Web hold mode advertises the web cycle key (`) and Release Alt.
          const footer = hud.getByTestId("workspace-switcher-footer");
          await expect(footer).toContainText("`");
          await expect(footer).toContainText("Release Alt");
          expect(await readSwitcherRowIds(page)).toEqual([delta, gamma, beta, alpha]);
          await expect(hud).toHaveAttribute("tabindex", "-1");
          await expectHighlightedRow(hud, switcherRow(hud, gamma));

          await page.keyboard.press("Tab");
          await expectHighlightedRow(hud, switcherRow(hud, beta));
          await expect(page).toHaveURL(new RegExp(`/workspace/${delta}$`));
          await page.keyboard.press("Tab");
          await expectHighlightedRow(hud, switcherRow(hud, alpha));
          await page.keyboard.press("Shift+Tab");
          await expectHighlightedRow(hud, switcherRow(hud, beta));
        } finally {
          await page.keyboard.up("Alt");
        }
        await expect(hudRoot).toHaveCount(0);
        await expectOpenWorkspace(page, beta);
      });

      await test.step("pressing Escape cancels without switching", async () => {
        await holdSwitcherOpen(page);
        try {
          await page.keyboard.press("Tab");
          await page.keyboard.press("Escape");
        } finally {
          await page.keyboard.up("Alt");
        }
        await expect(hudRoot).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/workspace/${beta}$`));
      });

      await test.step("pressing a digit jumps directly to that row", async () => {
        await holdSwitcherOpen(page);
        try {
          expect(await readSwitcherRowIds(page)).toEqual([beta, delta, gamma, alpha]);
          await page.keyboard.press("Digit4");
        } finally {
          await page.keyboard.up("Alt");
        }
        await expect(hudRoot).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/workspace/${alpha}$`));
      });

      await test.step("Command Center opens a sticky switcher that commits on Enter", async () => {
        await openStickySwitcher(page);
        await page.keyboard.press("Enter");
        await expect(hudRoot).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/workspace/${beta}$`));
      });

      await test.step("selecting a workspace archived while listed stays put", async () => {
        const hud = await openStickySwitcher(page);
        const staleRow = switcherRow(hud, alpha);
        await expect(staleRow).toBeVisible();

        // Archive Alpha from another client while the frozen HUD stays open.
        const archived = await project.client.archiveWorkspace(alpha);
        expect(archived.error).toBeNull();
        await expect(
          page.getByTestId(`sidebar-workspace-row-${getServerId()}:${alpha}`),
        ).toHaveCount(0);

        await staleRow.click();
        await expect(hudRoot).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/workspace/${beta}$`));
      });
    } finally {
      await project.cleanup();
    }
  });

  test("the switcher returns to a plugin screen the user opened", async ({ page }) => {
    test.setTimeout(120_000);
    const project = await seedWorkspace({ repoPrefix: "switcher-screen-", title: "Alpha" });

    try {
      const created = await project.client.createWorkspace({
        source: { kind: "directory", path: project.repoPath },
        title: "Beta",
      });
      expect(created.error).toBeNull();
      const alpha = project.workspaceId;
      const beta = created.workspace!.id;

      await withInstalledDirectoryPlugins(
        [{ id: RECENT_SCREEN_PLUGIN_ID, source: RECENT_SCREEN_PLUGIN_SOURCE }],
        () => runRecentScreenJourney(page, { alpha, beta }),
      );
    } finally {
      await project.cleanup();
    }
  });

  test("focus mode applies to the workspace screen only and stays escapable", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "focus-mode-" });
    await page.setViewportSize({ width: 1280, height: 900 });
    await workspace.navigateTo();
    const workspaceUrl = page.url();
    const exitFocusMode = exitFocusModeButton(page);
    const settingsButton = page.getByRole("button", { name: "Settings", exact: true });
    const settingsSidebar = page.getByRole("navigation", { name: "Settings" });

    await test.step("focus mode hides app chrome on the workspace but not in Settings", async () => {
      await expect(settingsButton).toBeVisible();
      await expect(exitFocusMode).toHaveCount(0);
      await enterFocusMode(page);
      await expect(settingsButton).toHaveCount(0);

      await pressSettingsShortcut(page);
      await expect(settingsSidebar).toBeVisible();
      await expect(exitFocusMode).toHaveCount(0);
      await page.reload();
      await expect(settingsSidebar).toBeVisible();
      await expect(exitFocusMode).toHaveCount(0);
    });

    await test.step("shortcuts pressed outside the workspace leave its focus mode alone", async () => {
      await pressRightSidebarShortcut(page);
      await page.goto(workspaceUrl);
      await expect(exitFocusMode).toBeVisible();

      await pressSettingsShortcut(page);
      await expect(settingsSidebar).toBeVisible();
      await pressFocusModeShortcut(page);
      await page.goto(workspaceUrl);
      await expect(exitFocusMode).toBeVisible();
    });

    await test.step("the exit button restores the app chrome", async () => {
      await exitFocusMode.click();
      await expect(exitFocusMode).toHaveCount(0);
      await expect(settingsButton).toBeVisible();
    });

    await test.step("the compact workspace menu keeps the exit reachable", async () => {
      await enterFocusMode(page);
      await exitFocusModeFromCompactHeader(page);
      await expect(exitFocusMode).toHaveCount(0);
      await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
    });

    await test.step("a sidebar shortcut exits focus mode and runs its action", async () => {
      await enterFocusMode(page);
      await pressRightSidebarShortcut(page);
      await expect(exitFocusMode).toHaveCount(0);
      await expect(
        page.getByText("Changes", { exact: true }).filter({ visible: true }).first(),
      ).toBeVisible();
    });
  });
});

test.describe("Workspace panes", () => {
  test("split panes share one header through resizing, closing, and stacking", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    const workspace = await seedWorkspace({ repoPrefix: "split-header-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await clickNewChat(page);
      await openNewTabMenuWithShortcut(page);
      await expect(visible(page, "workspace-header-title")).toHaveCount(1);
      await splitPane(page, "Split pane right");
      const [left, right] = [panes(page).nth(0), panes(page).nth(1)];

      await test.step("wide panes share a header and keep their tab rails", async () => {
        await expectOneSharedWorkspaceHeader(page);
        await expectPanesKeepTabRails(page);
        await expectTabStripScrollable(left, false);
        await expectTabStripScrollable(right, false);
      });

      await test.step("a narrow pane keeps its rail beside a wide pane", async () => {
        await splitDividers(page).dragTo(left, { targetPosition: { x: 200, y: 300 } });
        await expectTabStripScrollable(left, true);
        await expectTabStripScrollable(right, false);
        await expect(left.getByTestId("workspace-new-tab-button")).toBeVisible();
        await expectPanesKeepTabRails(page);
        await expectOneSharedWorkspaceHeader(page);
      });

      await test.step("a narrow viewport keeps the shared header and both rails", async () => {
        await splitDividers(page).dragTo(right, { targetPosition: { x: 400, y: 300 } });
        await expectTabStripScrollable(left, false);
        await page.setViewportSize({ width: 760, height: 900 });
        await expectPanesKeepTabRails(page);
        await expectOneSharedWorkspaceHeader(page);
      });

      await test.step("closing the split restores the compact single-pane header", async () => {
        await page.setViewportSize({ width: 1600, height: 900 });
        const emptyPaneRail = right.getByTestId("workspace-tabs-row");
        await emptyPaneRail.locator('[data-testid^="workspace-tab-"]').first().hover();
        await emptyPaneRail.locator('[data-testid*="-close-"]').first().click();
        await expect(splitDividers(page)).toHaveCount(0);
        await expect(visible(page, "workspace-header-title")).toHaveCount(1);
        await page.setViewportSize({ width: 760, height: 900 });
        await expect(visible(page, "workspace-tabs-row")).toHaveCount(0);
        await expect(visible(page, "workspace-tab-switcher-trigger")).toHaveCount(1);
        await expect(visible(page, "workspace-header-title")).toHaveCount(1);
      });

      await test.step("stacked panes share one header", async () => {
        await page.setViewportSize({ width: 1600, height: 900 });
        await splitPane(page, "Split pane down");
        await expectOneSharedWorkspaceHeader(page);
        await expectPanesKeepTabRails(page);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("splitting, switching tabs, and opening Settings keep the composer and terminal mounted", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    // Keep both split panes wide enough for the tab-rail interactions below.
    await page.setViewportSize({ width: 1600, height: 900 });
    const workspace = await seedWorkspace({ repoPrefix: "pane-remount-" });

    try {
      const agent = await createIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: `pane-remount-${Date.now()}`,
      });
      await openWorkspaceWithAgents(page, [agent]);
      await expectComposerVisible(page);
      const composer = visibleComposer(page);
      const originalComposer = await captureRenderedNode(composer);
      const agentTab = page.getByTestId(`workspace-tab-agent_${agent.id}`).first();

      await test.step("opening the first split pane preserves the composer", async () => {
        await runWorkspaceActionFromCommandCenter(page, "Split pane right");
        await expect(page.getByTestId("workspace-new-tab-panel")).toHaveCount(1, {
          timeout: 30_000,
        });
        await expect(page.getByTestId("message-input-root").filter({ visible: true })).toHaveCount(
          1,
        );
        await expectNodeConnected(originalComposer);
      });

      await test.step("Settings hides an open rename dialog and preserves the composer", async () => {
        await agentTab.click({ button: "right" });
        await page.getByTestId(`workspace-tab-context-agent_${agent.id}-rename`).click();
        const renameModalId = `workspace-tab-rename-modal-agent-${agent.id}`;
        const renameInput = renameModalInput(page, renameModalId);
        await expect(renameInput).toBeVisible();

        await pressSettingsShortcut(page);
        await expect(page).toHaveURL(/\/settings\/general$/);
        await expect(renameInput).not.toBeVisible();
        await clickSettingsBackToWorkspace(page);
        await expectSameRenderedNode(originalComposer, composer);

        // The hidden workspace keeps its dialog, so it is back and waiting.
        await expect(renameInput).toBeVisible();
        await page.getByTestId(`${renameModalId}-cancel`).click();
        await expect(renameInput).not.toBeVisible();
      });

      await clickNewTerminal(page);
      await expectTerminalSurfaceVisible(page);
      const terminal = terminalSurfaceLocator(page);
      const originalTerminal = await captureRenderedNode(terminal);

      await test.step("switching tabs preserves the terminal", async () => {
        await agentTab.click();
        await expectComposerVisible(page);
        await expectNodeConnected(originalTerminal);
        await clickFirstTerminalTab(page);
        await expectSameRenderedNode(originalTerminal, terminal);
      });

      await test.step("opening Settings preserves the terminal", async () => {
        await openSettings(page);
        await clickSettingsBackToWorkspace(page);
        await expectSameRenderedNode(originalTerminal, terminal);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("opening Settings on a compact layout keeps the agent composer mounted", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 480, height: 900 });
    const serverId = getServerId();
    const workspace = await seedWorkspace({ repoPrefix: "compact-settings-pane-retention-" });

    try {
      const agent = await createIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: `compact-settings-pane-retention-${Date.now()}`,
      });
      await page.goto(buildHostAgentDetailRoute(serverId, agent.id, agent.workspaceId));
      await expectComposerVisible(page);
      const composer = visibleComposer(page);
      const originalComposer = await captureRenderedNode(composer);

      const workspaceRoute = buildHostWorkspaceRoute(serverId, workspace.workspaceId);
      await openCompactSettings(page, workspaceRoute);
      await page.goBack();
      await page.waitForURL((url) => url.pathname === workspaceRoute);
      await expectSameRenderedNode(originalComposer, composer);
    } finally {
      await workspace.cleanup();
    }
  });

  test("inactive composers expire while switching between other workspaces", async ({
    page,
    withWorkspace,
  }) => {
    const first = await withWorkspace({ prefix: "deck-expiry-first-" });
    const second = await withWorkspace({ prefix: "deck-expiry-second-" });
    const third = await withWorkspace({ prefix: "deck-expiry-third-" });
    const oneMinute = 60_000;

    await page.clock.install();
    await gotoAppShell(page);
    await selectWorkspace(page, first.workspaceId);
    await clickNewChat(page);
    const composer = await captureRenderedNode(
      page.getByTestId("message-input-root").filter({ visible: true }),
    );

    await selectWorkspace(page, second.workspaceId);
    await page.clock.fastForward(9 * oneMinute);
    await expectNodeConnected(composer);

    await selectWorkspace(page, third.workspaceId);
    await page.clock.fastForward(2 * oneMinute);
    await expect.poll(() => isRenderedNodeConnected(composer)).toBe(false);
  });
});
