import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Locator, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { addProjectFlow, openAddProjectFlow } from "../support/helpers/add-project-flow";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import {
  allChangesToggle,
  hideAllChanges,
  openWhatsNew,
  release,
  serveChangelog,
  showAllChanges,
} from "../support/helpers/changelog";
import {
  addOfflineHostsAndReload,
  expectHostsSettingsOpen,
  manageHostsButton,
} from "../support/helpers/hosts";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import {
  chooseFromPhoneMore,
  expectPhoneMoreRows,
  openPhoneHostsPicker,
  openPhoneMoreSheet,
  phoneFloatingControls,
  phoneMoreRow,
  phoneMoreSheet,
} from "../support/helpers/phone-sidebar";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";
import {
  approveSidebarPluginsInUi,
  installSidebarPlugins,
  LEGACY_PLUGIN_ID,
  SHOWCASE_PLUGIN_ID,
} from "../support/helpers/plugin-sidebar-items";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { openSettingsSection } from "../support/helpers/settings";
import {
  closeProjectContextMenu,
  closeWorkspaceContextMenu,
  expectProjectContextMenuActions,
  expectWorkspaceContextMenuActions,
  expectWorkspaceContextMenuOwnsAttention,
  expectWorkspaceRowHoverCleared,
  openProjectContextMenu,
  openWorkspaceContextMenu,
  openWorkspaceSidebarKebab,
  selectSidebarGrouping,
  showWorkspaceHoverCard,
} from "../support/helpers/sidebar";
import {
  chooseFooterOverflowAction,
  expectFooterActionsInline,
  expectFooterOverflowActions,
  footerOverflowMenu,
  openFooterOverflow,
  seedDockedSidebarWidth,
} from "../support/helpers/sidebar-footer-overflow";
import {
  expectFooterIconRow,
  expectFooterItemHidden,
  expectFooterOrder,
  expectFooterSeparator,
  expectFooterSettingsKeys,
  expectSidebarItemHidden,
  expectSidebarNavSettingsOrder,
  expectSidebarNavSettingsRow,
  expectSidebarOrder,
  leaveSettings,
  moveFooterItemUp,
  moveSidebarNavItemUp,
  openSidebarNavSettings,
  seedSidebarFooterPreferences,
  seedSidebarNavPreferences,
  setFooterItemVisible,
  setSidebarNavItemVisible,
} from "../support/helpers/sidebar-nav-settings";
import {
  expectOpenRowShownOnce,
  expectSidebarSection,
  sidebarRow,
  toggleProjectGroup,
  toggleSidebarSection,
  toggleStatusGroup,
} from "../support/helpers/sidebar-sections";
import { withSidebarViews } from "../support/helpers/sidebar-views";
import { installUsageReportsFixture } from "../support/helpers/usage-reports";
import {
  claudeAndCodexReports,
  expectCompactSidebarOpen,
  expectPinnedUsage,
  openCompactSidebar,
} from "../support/helpers/usage-sidebar-item";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

const DISCORD_DESTINATION =
  /^https:\/\/(?:discord\.gg\/jz8T2uahpH|discord\.com\/invite\/jz8T2uahpH)(?:[/?#]|$)/;
const GITHUB_ISSUE_DESTINATION =
  /^https:\/\/github\.com\/(?:getpaseo\/paseo\/issues\/new\?template=bug-report\.yml&paseo-version=\d+\.\d+\.\d+|login\?return_to=https%3A%2F%2Fgithub\.com%2Fgetpaseo%2Fpaseo%2Fissues%2Fnew%3Ftemplate%3Dbug-report\.yml%26paseo-version%3D\d+\.\d+\.\d+)/;
const CHANGELOG_DESTINATION = /^https:\/\/paseo\.sh\/changelog(?:[/?#]|$)/;
const APP_VERSION = /^Paseo\s*v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const PHONE_PLACES = { width: 354, height: 760 };
const DESKTOP_PLACES = { width: 1280, height: 900 };
const PLACES_INBOX_PLUGIN = "places-inbox";
const PLACES_DEPLOYS_PLUGIN = "places-deploys";

const ALL_INLINE_FOOTER_ACTIONS = [
  "sidebar-add-project",
  "sidebar-usage-icon",
  "sidebar-hosts-trigger",
  "sidebar-schedules",
  "sidebar-archived",
  "sidebar-help",
  "sidebar-settings",
];
const NARROW_TOUCH_FOOTER_LINE = [
  "sidebar-add-project",
  "sidebar-hosts-trigger",
  "sidebar-footer-overflow",
  "sidebar-settings",
];

async function showDeveloperToast(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.getElementById("error-toast")?.remove();
    const toast = document.createElement("div");
    toast.id = "error-toast";
    toast.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:white";
    const button = document.createElement("button");
    button.style.cssText = "width:24px;height:24px";
    button.addEventListener("click", () => toast.remove());
    toast.attachShadow({ mode: "open" }).appendChild(button);
    document.body.appendChild(toast);
  });
}

async function openHelpMenu(page: Page): Promise<void> {
  await page.getByTestId("sidebar-help").click();
  await expect(page.getByTestId("sidebar-help-menu")).toBeVisible();
}

async function expectDiagnosticReport(page: Page): Promise<void> {
  const sheet = page.getByTestId("app-diagnostic-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Copy diagnostic" })).toBeEnabled({
    timeout: 30_000,
  });
  await expect(page.getByText(/App version:/).first()).toBeVisible();
}

async function closeSheet(page: Page, testID: string): Promise<void> {
  const sheet = page.getByTestId(testID);
  await sheet.getByLabel("Close").click();
  await expect(sheet).not.toBeVisible();
}

async function expectExternalPage(
  page: Page,
  actionTestID: string,
  expectedUrl: RegExp,
): Promise<void> {
  const popupPromise = page.waitForEvent("popup");
  await page.getByTestId(actionTestID).click();
  const popup = await popupPromise;
  expect(popup.url()).toMatch(expectedUrl);
  await popup.close();
}

async function closeCompactMenuSheet(page: Page): Promise<void> {
  const backdrop = page.getByRole("button", { name: "Bottom sheet backdrop" }).first();
  await backdrop.click({ position: { x: 12, y: 12 } });
  await expect(backdrop).not.toBeVisible({ timeout: 10_000 });
}

function buildPlacePluginSource(
  items: { section: "header" | "footer"; id: string; title: string }[],
): string {
  const calls = items
    .map(
      (item) =>
        `client.${item.section === "header" ? "addSidebarHeaderItem" : "addSidebarFooterItem"}({ id: ${JSON.stringify(item.id)}, title: ${JSON.stringify(item.title)}, Component: Item });`,
    )
    .join("\n  ");
  return `import React from "react";
import { SidebarRow } from "@getpaseo/plugin/client/ui";

function Item() {
  return <SidebarRow icon="Blocks" onPress={() => {}} />;
}

export default function contribute(client) {
  ${calls}
  return () => {};
}
`;
}

const PLACES_PLUGINS = {
  [PLACES_INBOX_PLUGIN]: buildPlacePluginSource([
    { section: "header", id: "inbox", title: "Inbox" },
  ]),
  [PLACES_DEPLOYS_PLUGIN]: buildPlacePluginSource([
    { section: "header", id: "deploys", title: "Deploys" },
    { section: "footer", id: "linear", title: "Linear" },
  ]),
};

async function installPlacePlugins(ids: (keyof typeof PLACES_PLUGINS)[]) {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const config = await client.getDaemonConfig();
  const directories: string[] = [];
  await client.patchDaemonConfig({ pluginsEnabled: true });
  for (const id of ids) {
    const directory = await mkdtemp(path.join(tmpdir(), `paseo-${id}-`));
    directories.push(directory);
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id, requirements: pluginRequirements }),
    );
    await writeFile(path.join(directory, "index.client.tsx"), PLACES_PLUGINS[id]);
    await client.installDirectoryPlugin(directory);
  }
  return async () => {
    for (const id of ids) await client.removePlugin(id);
    await client.patchDaemonConfig({ pluginsEnabled: config.config.pluginsEnabled });
    await client.close();
    await Promise.all(
      directories.map((directory) => rm(directory, { recursive: true, force: true })),
    );
  };
}

async function openSidebarSettingsScreen(page: Page): Promise<void> {
  await page.goto("/settings/sidebar");
  await expect(page.getByText("Sidebar view", { exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
}

function placeCard(page: Page, place: string): Locator {
  return page.locator(`[data-testid="sidebar-nav-section-${place}"]:visible`);
}

async function expectPlaceCards(page: Page, places: string[]): Promise<void> {
  for (const place of ["plugins", "more", "header", "footer"]) {
    await expect(placeCard(page, place)).toHaveCount(places.includes(place) ? 1 : 0);
  }
}

async function gotoPhoneWorkspace(page: Page, workspaceId: string): Promise<void> {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
  await expect(page.getByRole("button", { name: "Open menu", exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
}

async function openPhoneSidebarControls(page: Page, workspaceId: string): Promise<void> {
  await gotoPhoneWorkspace(page, workspaceId);
  await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
  await expect(page.locator('[data-testid="sidebar-floating-controls"]:visible')).toBeVisible();
}

function visiblePluginPill(page: Page, pluginId: string, itemId: string): Locator {
  return page.locator(`[data-testid="plugin-sidebar-${pluginId}-${itemId}"]:visible`).first();
}

async function seedStockPlacesSettings(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("places-stock-seeded")) return;
    sessionStorage.setItem("places-stock-seeded", "1");
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({
        sidebarNavItems: [{ key: "schedules", visible: false }],
        sidebarFooterItems: [{ key: "usage", visible: false }],
      }),
    );
  });
}

async function clearAppSettings(page: Page): Promise<void> {
  await page.evaluate(() => localStorage.removeItem("@paseo:app-settings"));
}

async function expectDomOrder(first: Locator, second: Locator): Promise<void> {
  const firstHandle = await first.elementHandle();
  const secondHandle = await second.elementHandle();
  if (!firstHandle || !secondHandle) {
    throw new Error("Expected both elements to exist when checking DOM order");
  }
  try {
    const follows = await first.evaluate(
      (firstEl, secondEl) =>
        Boolean(firstEl.compareDocumentPosition(secondEl) & Node.DOCUMENT_POSITION_FOLLOWING),
      secondHandle,
    );
    expect(follows).toBe(true);
  } finally {
    await firstHandle.dispose();
    await secondHandle.dispose();
  }
}

test.describe("Sidebar chrome, help, and settings", () => {
  test("desktop shell exposes default chrome, help menu, changelog, shortcuts, and diagnostics", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
    });
    await serveChangelog(page, [
      "# Changelog",
      "",
      "## 9.1.0 - 2026-03-04",
      "",
      "- **Background tasks:** Paseo now shows the tasks an agent is running.",
      "",
      "### Sparkles",
      "",
      "- Added a brand new thing",
      "",
      "> [!WARNING]",
      "> Read this before upgrading.",
      "",
      "```md",
      "## 0.0.0 - 1999-01-01",
      "```",
      "",
      "### Fixed",
      "",
      "- Fixed a crash",
      "",
      "## 9.0.0 - 2026-02-01",
      "",
      "### Fixed",
      "",
      "- Fixed an older thing",
      "",
    ]);

    await gotoAppShell(page);

    await test.step("developer toasts do not block concurrent sidebar layout checks", async () => {
      await showDeveloperToast(page);
      await expect(page.locator('[data-testid="sidebar-search"]:visible')).toBeVisible();
      await expect(
        page.locator('[data-testid="sidebar-global-new-workspace"]:visible'),
      ).toBeVisible();
      await expectFooterIconRow(page, { usageIcon: false });
      await expect(page.locator("#error-toast")).toBeHidden();
    });

    await test.step("built-in items sit cleanly in top bar and footer", async () => {
      await expect(page.locator('[data-testid="sidebar-schedules"]:visible')).toBeVisible();
      await expect(page.locator('[data-testid="sidebar-nav-drag-strip"]:visible')).toHaveCount(0);
      await expect(page.locator('[data-testid="sidebar-nav-separator"]:visible')).toHaveCount(0);

      await openSidebarNavSettings(page);
      await expect(page.getByTestId("sidebar-nav-section-header")).toHaveCount(0);
      await expect(page.getByTestId("sidebar-nav-section-footer")).toBeVisible();
      await leaveSettings(page);
    });

    await test.step("help menu opens diagnostics, searchable keyboard shortcuts, and support links", async () => {
      await expect(page.getByTestId("sidebar-help")).toBeVisible();
      await openHelpMenu(page);
      await expect(page.getByText("Help", { exact: true })).toBeVisible();
      await expect(page.getByText("Report an issue", { exact: true })).toBeVisible();
      await expect(page.getByText("What's new", { exact: true })).toBeVisible();
      await expect(page.getByTestId("sidebar-help-version")).toHaveText(APP_VERSION);

      await page.getByTestId("sidebar-help-diagnostics").click();
      await expectDiagnosticReport(page);
      await closeSheet(page, "app-diagnostic-sheet");

      await openHelpMenu(page);
      await page.getByTestId("sidebar-help-shortcuts").click();
      const dialog = page.getByTestId("keyboard-shortcuts-dialog");
      await expect(dialog).toBeVisible();

      const search = page.getByPlaceholder("Search shortcuts");
      await search.fill("command+n");
      await expect(dialog.getByText("New workspace", { exact: true })).toBeVisible();
      await search.fill("interrupt");
      await expect(dialog.getByText("Interrupt agent", { exact: true })).toBeVisible();
      await expect(dialog.getByText("New workspace", { exact: true })).toHaveCount(0);
      await search.fill("no matching shortcut");
      await expect(dialog.getByText("No results found", { exact: true })).toBeVisible();
      await search.fill("");
      await expect(dialog.getByText("New workspace", { exact: true })).toBeVisible();
      await closeSheet(page, "keyboard-shortcuts-dialog");

      await openHelpMenu(page);
      await expectExternalPage(page, "sidebar-help-discord", DISCORD_DESTINATION);

      await openHelpMenu(page);
      await expectExternalPage(page, "sidebar-help-github", GITHUB_ISSUE_DESTINATION);
    });

    await test.step("changelog sheet renders highlights, expands sections, and links website", async () => {
      const sheet = await openWhatsNew(page);
      const latest = release(sheet, "9.1.0");
      const older = release(sheet, "9.0.0");

      await expect(latest.getByText("March 4, 2026", { exact: true })).toBeVisible();
      await expect(
        latest.getByText("Paseo now shows the tasks an agent is running."),
      ).toBeVisible();
      await expect(latest.getByText("Added a brand new thing")).toHaveCount(0);
      await expect(latest.getByText("Fixed a crash")).toHaveCount(0);

      await showAllChanges(latest);
      await expect(latest.getByText("Sparkles", { exact: true })).toBeVisible();
      await expect(latest.getByText("Added a brand new thing")).toBeVisible();
      await expect(latest.getByText("Read this before upgrading.")).toBeVisible();
      await expect(latest.getByText("Fixed a crash")).toBeVisible();
      await expect(release(sheet, "0.0.0")).toHaveCount(0);

      await hideAllChanges(latest);
      await expect(latest.getByText("Added a brand new thing")).toHaveCount(0);
      await expect(
        latest.getByText("Paseo now shows the tasks an agent is running."),
      ).toBeVisible();

      await expect(older.getByText("Fixed an older thing")).toBeVisible();
      await expect(allChangesToggle(older)).toHaveCount(0);

      await expectExternalPage(page, "changelog-open-website", CHANGELOG_DESTINATION);
      await closeSheet(page, "changelog-sheet");
    });

    await test.step("diagnostics remain available from Settings > About", async () => {
      await openSettings(page);
      await openSettingsSection(page, "about");
      await page.getByRole("button", { name: "Run", exact: true }).click();
      await expectDiagnosticReport(page);
      await closeSheet(page, "app-diagnostic-sheet");
    });
  });

  test("ignores retired built-in header keys without rendering empty header chrome", async ({
    page,
  }) => {
    await seedSidebarNavPreferences(page, [
      { key: "new-workspace", visible: false },
      { key: "history", visible: true },
      { key: "search", visible: false },
      { key: "schedules", visible: false },
    ]);
    await gotoAppShell(page);

    await expect(page.locator('[data-testid="sidebar-settings"]:visible')).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator('[data-testid="sidebar-search"]:visible')).toBeVisible();
    await expect(
      page.locator('[data-testid="sidebar-global-new-workspace"]:visible'),
    ).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-schedules"]:visible')).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-nav-drag-strip"]:visible')).toHaveCount(0);
    await expect(page.locator('[data-testid="sidebar-nav-separator"]:visible')).toHaveCount(0);
  });

  test("Usage is offered once across desktop item, footer icon, and compact More sheet", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
    await seedSidebarFooterPreferences(page, [
      { key: "add-project", visible: false },
      { key: "usage", visible: true },
    ]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoAppShell(page);

    await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
    await expectFooterIconRow(page, { usageIcon: false });
    await expectFooterSeparator(page, true);
    await openAddProjectFlow(page);
    await page.keyboard.press("Escape");
    await expect(addProjectFlow(page)).toBeHidden();

    await openSidebarNavSettings(page);
    await expectFooterSettingsKeys(page, ["usage"]);
    await setFooterItemVisible(page, "usage", false);
    await leaveSettings(page);
    await expectFooterSeparator(page, false);
    await expectFooterIconRow(page, { usageIcon: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await openCompactSidebar(page);
    await expect(page.locator('[data-testid="sidebar-usage"]:visible')).toHaveCount(0);
    await openPhoneMoreSheet(page);
    await expect(phoneMoreRow(page, "Usage")).toBeVisible();
    await openAddProjectFlow(page);
    await page.keyboard.press("Escape");
    await expect(addProjectFlow(page)).toBeHidden();
    await expectCompactSidebarOpen(page);

    await page.setViewportSize({ width: 1440, height: 900 });
    await openSidebarNavSettings(page);
    await setFooterItemVisible(page, "usage", true);
    await leaveSettings(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await openCompactSidebar(page);
    await expectCompactSidebarOpen(page);
    await expect(page.locator('[data-testid="sidebar-usage"]:visible')).toHaveCount(1);
    await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
    await openPhoneMoreSheet(page);
    await expect(phoneMoreRow(page, "Usage")).toHaveCount(0);
    await expect(page.locator('[data-testid="sidebar-usage"]:visible')).toHaveCount(1);
  });
});

test.describe("Sidebar plugin navigation and views", () => {
  test("plugin header and footer items reorder, toggle, and persist in Appearance settings", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const deploysKey = `plugin:${SHOWCASE_PLUGIN_ID}:deploys`;
    const entryKey = `plugin:${LEGACY_PLUGIN_ID}:entry`;
    const hiddenKey = `plugin:${LEGACY_PLUGIN_ID}:hidden`;
    const syncKey = `plugin:${SHOWCASE_PLUGIN_ID}:sync`;
    const brokenKey = `plugin:${SHOWCASE_PLUGIN_ID}:broken`;

    const { cleanup } = await installSidebarPlugins();
    try {
      await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
      // Keys for the fixed footer icon buttons are ignored.
      await seedSidebarFooterPreferences(page, [
        { key: "usage", visible: true },
        { key: "help", visible: false },
        { key: "hosts", visible: false },
        { key: "import", visible: false },
      ]);
      await gotoAppShell(page);
      await approveSidebarPluginsInUi(page);

      await test.step("Header and Footer cards list registered plugin items", async () => {
        await openSidebarNavSettings(page);
        await expect(page.getByTestId("sidebar-nav-section-header-info")).toHaveAccessibleName(
          "About Header",
        );
        await expectSidebarNavSettingsRow(page, {
          key: deploysKey,
          label: "Deploys",
          visible: true,
        });
        await expectSidebarNavSettingsRow(page, {
          key: entryKey,
          label: "Legacy entry",
          visible: true,
        });
        await expectSidebarNavSettingsRow(page, {
          key: hiddenKey,
          label: "Legacy hidden",
          visible: true,
        });
        await expect(page.getByTestId("sidebar-nav-section-footer-info")).toHaveAccessibleName(
          "About Footer",
        );
        await expectFooterSettingsKeys(page, ["usage", syncKey, brokenKey]);
        await leaveSettings(page);
        await expectFooterOrder(page, ["usage", syncKey]);
        await expectFooterIconRow(page, { usageIcon: false });
        await expectFooterSeparator(page, true);
      });

      await test.step("reordering header and footer items updates the sidebar", async () => {
        await openSidebarNavSettings(page);
        await expectSidebarNavSettingsOrder(page, [entryKey, hiddenKey]);
        await moveSidebarNavItemUp(page, hiddenKey);
        await expectSidebarNavSettingsOrder(page, [hiddenKey, entryKey]);

        await moveFooterItemUp(page, syncKey);
        await setFooterItemVisible(page, "usage", false);
        await expectFooterSettingsKeys(page, [syncKey, "usage", brokenKey]);
        await leaveSettings(page);

        await expectSidebarOrder(page, [hiddenKey, entryKey]);
        await expect(page.locator('[data-testid="sidebar-nav-separator"]:visible')).toHaveCount(1);
        await expectFooterItemHidden(page, "usage");
        await expect(
          page.locator(`[data-testid="plugin-sidebar-footer-${SHOWCASE_PLUGIN_ID}-sync"]:visible`),
        ).toBeVisible();
        await expectFooterIconRow(page, { usageIcon: true });
        await expectFooterSeparator(page, true);
      });

      await test.step("toggling a header item off and footer changes persist across reload", async () => {
        await openSidebarNavSettings(page);
        await setSidebarNavItemVisible(page, entryKey, false, "Legacy entry");
        await leaveSettings(page);
        await expectSidebarItemHidden(page, entryKey);

        await page.reload();
        await expect(page.locator('[data-testid="sidebar-settings"]:visible')).toBeVisible({
          timeout: 30_000,
        });
        await expectSidebarItemHidden(page, entryKey);
        await expect(
          page.locator(`[data-testid="plugin-sidebar-footer-${SHOWCASE_PLUGIN_ID}-sync"]:visible`),
        ).toBeVisible();
        await expectFooterItemHidden(page, "usage");
        await expectFooterIconRow(page, { usageIcon: true });
        await expectFooterSeparator(page, true);
        await openSidebarNavSettings(page);
        await expectFooterSettingsKeys(page, [syncKey, "usage", brokenKey]);
      });
    } finally {
      await cleanup();
    }
  });

  test("sidebar views replace the content, preserve chrome, and recover to the default", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await withSidebarViews(page, async (views) => {
      await views.expectDefault();
      await views.chooseWorkspaces();
      await views.expectNavRowsAboveViewOnPhone();
      await views.exerciseExamples();
      await views.exerciseTerminals();
      await views.restoreDefault();
      await views.recoverFromFailure();
      await views.chooseWorkspaces();
      await views.disableChosenView();
    });
  });

  test("Settings > Sidebar lists layout places across phone and desktop breakpoints", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const workspace = await seedWorkspace({ repoPrefix: "sidebar-settings-places-" });
    const cleanups: (() => Promise<void>)[] = [workspace.cleanup];

    try {
      await test.step("stock phone hides place cards while More keeps Usage and Schedules", async () => {
        await page.setViewportSize(PHONE_PLACES);
        await seedStockPlacesSettings(page);
        await openSidebarSettingsScreen(page);
        await expectPlaceCards(page, []);

        await openPhoneSidebarControls(page, workspace.workspaceId);
        await expect(page.locator('[data-testid="sidebar-phone-logo"]:visible')).toBeVisible();
        await page.locator('[data-testid="sidebar-more"]:visible').click();
        await expect(page.locator('[data-testid="sidebar-more-archived"]:visible')).toBeVisible();
        await expect(page.locator('[data-testid="sidebar-usage-icon"]:visible')).toBeVisible();
        await expect(page.locator('[data-testid="sidebar-schedules"]:visible')).toBeVisible();

        await page.setViewportSize(DESKTOP_PLACES);
        await openSidebarSettingsScreen(page);
        await expectPlaceCards(page, ["footer"]);

        // Crossing the width class switches the page with the sidebar, without a reload.
        await page.setViewportSize(PHONE_PLACES);
        await expectPlaceCards(page, []);
        await clearAppSettings(page);
      });

      await test.step("one header plugin adds a Plugins card with no reorder arrows", async () => {
        cleanups.push(await installPlacePlugins([PLACES_INBOX_PLUGIN]));
        await gotoPhoneWorkspace(page, workspace.workspaceId);
        await approveClientPluginsInUi(page, [PLACES_INBOX_PLUGIN]);
        await openSidebarSettingsScreen(page);
        await expectPlaceCards(page, ["plugins"]);
        await expect(placeCard(page, "plugins").getByTestId(/^sidebar-nav-move-/)).toHaveCount(0);

        await openPhoneSidebarControls(page, workspace.workspaceId);
        await expect(visiblePluginPill(page, PLACES_INBOX_PLUGIN, "inbox")).toBeVisible();
      });

      await test.step("arrows reorder pills within Plugins and footer plugins get a More menu card", async () => {
        cleanups.push(await installPlacePlugins([PLACES_DEPLOYS_PLUGIN]));
        await gotoPhoneWorkspace(page, workspace.workspaceId);
        await approveClientPluginsInUi(page, [PLACES_DEPLOYS_PLUGIN]);
        await openSidebarSettingsScreen(page);
        await expectPlaceCards(page, ["plugins", "more"]);

        const plugins = placeCard(page, "plugins");
        const inboxKey = `plugin:${PLACES_INBOX_PLUGIN}:inbox`;
        const deploysKey = `plugin:${PLACES_DEPLOYS_PLUGIN}:deploys`;
        const firstKey = (await plugins
          .getByTestId(/^sidebar-nav-item-/)
          .first()
          .getAttribute("data-testid"))!.replace("sidebar-nav-item-", "");
        const secondKey = firstKey === inboxKey ? deploysKey : inboxKey;
        await expect(plugins.getByTestId(`sidebar-nav-move-up-${firstKey}`)).toBeDisabled();

        const more = placeCard(page, "more");
        await expect(
          more.getByTestId(`sidebar-nav-item-plugin:${PLACES_DEPLOYS_PLUGIN}:linear`),
        ).toBeVisible();
        await expect(more.getByTestId(/^sidebar-nav-move-/)).toHaveCount(0);

        await plugins.getByTestId(`sidebar-nav-move-up-${secondKey}`).click();
        await expect(plugins.getByTestId(/^sidebar-nav-item-/).first()).toHaveAttribute(
          "data-testid",
          `sidebar-nav-item-${secondKey}`,
        );

        await openPhoneSidebarControls(page, workspace.workspaceId);
        const [first, second] =
          secondKey === inboxKey
            ? ([
                [PLACES_INBOX_PLUGIN, "inbox"],
                [PLACES_DEPLOYS_PLUGIN, "deploys"],
              ] as const)
            : ([
                [PLACES_DEPLOYS_PLUGIN, "deploys"],
                [PLACES_INBOX_PLUGIN, "inbox"],
              ] as const);
        await expectDomOrder(
          visiblePluginPill(page, first[0], first[1]),
          visiblePluginPill(page, second[0], second[1]),
        );

        await page.setViewportSize(DESKTOP_PLACES);
        await openSidebarSettingsScreen(page);
        await expectPlaceCards(page, ["header", "footer"]);
      });
    } finally {
      for (const cleanup of cleanups.toReversed()) await cleanup();
    }
  });
});

test.describe("Sidebar footer on a touch screen", () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: true });

  test.beforeEach(async ({ page }) => {
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
  });

  test("a narrow docked sidebar moves overflowing actions behind a caret", async ({ page }) => {
    await seedDockedSidebarWidth(page, 200);
    await gotoAppShell(page);
    await expectFooterActionsInline(page, NARROW_TOUCH_FOOTER_LINE);

    await test.step("Help opens as a page of the overflow menu", async () => {
      await openFooterOverflow(page);
      await expectFooterOverflowActions(page, [
        "Usage",
        "Schedules",
        "Archived",
        "Help and support",
      ]);
      await chooseFooterOverflowAction(page, "Help and support");
      await expect(page.getByRole("menuitem", { name: "What's new" })).toBeVisible();
      await expect(page.getByTestId("sidebar-help-menu")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(footerOverflowMenu(page)).toBeHidden();
    });

    await test.step("Usage opens from the overflow menu", async () => {
      await openFooterOverflow(page);
      await chooseFooterOverflowAction(page, "Usage");
      await expect(footerOverflowMenu(page)).toBeHidden();
      await expect(page.getByTestId("usage-modal")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("usage-modal")).toBeHidden();
    });

    await test.step("Add project and Settings keyboard shortcuts still work", async () => {
      await page.keyboard.press("Control+o");
      await expect(addProjectFlow(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(addProjectFlow(page)).toBeHidden();
      await page.keyboard.press("Control+,");
      await expect(page).toHaveURL(/\/settings\/general$/);
    });
  });

  test("a wide-enough sidebar keeps all seven actions inline", async ({ page }) => {
    await seedDockedSidebarWidth(page, 326);
    await gotoAppShell(page);
    await expectFooterActionsInline(page, ALL_INLINE_FOOTER_ACTIONS);
  });
});

test.describe("Sidebar touch-screen laptop footer", () => {
  test("keeps all seven footer actions inline with a fine primary pointer", async ({
    page,
    baseURL,
  }) => {
    await page.goto("/");
    await page.evaluate(() => localStorage.removeItem("@paseo:app-settings"));
    const storageState = await page.context().storageState();
    const touchBrowser = await chromium.launch({
      args: [
        "--blink-settings=primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=3",
      ],
    });
    try {
      const touchContext = await touchBrowser.newContext({
        baseURL,
        viewport: { width: 1280, height: 800 },
        storageState,
      });
      const touchPage = await touchContext.newPage();
      await touchPage.route(/:(6767)\b/, (route) => route.abort());
      await touchPage.routeWebSocket(/:(6767)\b/, async (ws) => {
        await ws.close({ code: 1008, reason: "Blocked connection to localhost:6767 during e2e." });
      });
      await seedSidebarFooterPreferences(touchPage, [{ key: "usage", visible: false }]);
      await seedDockedSidebarWidth(touchPage, 220);
      await gotoAppShell(touchPage);
      expect(
        await touchPage.evaluate(() => ({
          finePrimary: matchMedia("(pointer: fine)").matches,
          touchScreen: matchMedia("(any-pointer: coarse)").matches,
        })),
      ).toEqual({ finePrimary: true, touchScreen: true });
      await expectFooterActionsInline(touchPage, ALL_INLINE_FOOTER_ACTIONS);
      await touchContext.close();
    } finally {
      await touchBrowser.close();
    }
  });
});

test.describe("Compact mobile sidebar sheets and help", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("display preferences, workspace kebabs, and Help open action sheets without desktop shortcuts", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "sidebar-mobile-menu-sheet-" });
    const secondProject = await seedWorkspace({ repoPrefix: "sidebar-mobile-menu-filter-" });

    try {
      await gotoAppShell(page);
      await page.getByRole("button", { name: "Open menu", exact: true }).click();
      await waitForSidebarHydration(page);

      await test.step("display preferences opens as a bottom sheet", async () => {
        await page.getByTestId("sidebar-display-preferences-menu").click();
        await expect(page.getByRole("menuitem")).toHaveText([
          /^Grouping/,
          /^Sort/,
          /^Title/,
          "Show",
          "Project",
          "Show background",
        ]);
        await closeCompactMenuSheet(page);
      });

      await test.step("workspace kebab opens the Workspace actions sheet", async () => {
        const workspaceRow = page.getByTestId(
          `sidebar-workspace-row-${getServerId()}:${seeded.workspaceId}`,
        );
        await workspaceRow.hover();
        await workspaceRow
          .getByTestId(`sidebar-workspace-kebab-${getServerId()}:${seeded.workspaceId}`)
          .click();
        await expect(
          page.getByRole("button", { name: "Bottom sheet backdrop" }).first(),
        ).toBeVisible({ timeout: 10_000 });
        await expect(page.getByText("Workspace actions", { exact: true })).toBeVisible();
        await closeCompactMenuSheet(page);
      });

      await test.step("floating controls expose Search, Settings, More, New workspace and Help diagnostics", async () => {
        const buttons = phoneFloatingControls(page).getByRole("button");
        await expect(buttons).toHaveCount(4);
        await expect(buttons.nth(0)).toHaveAccessibleName("Search");
        await expect(buttons.nth(1)).toHaveAccessibleName("Settings");
        await expect(buttons.nth(2)).toHaveAccessibleName("More");
        await expect(buttons.nth(3)).toHaveAccessibleName("New workspace");

        await chooseFromPhoneMore(page, "Help and support");
        await expect(page.getByTestId("sidebar-help-diagnostics")).toBeVisible();
        await expect(page.getByTestId("sidebar-help-shortcuts")).toHaveCount(0);
        await page.getByTestId("sidebar-help-diagnostics").click();
        await expectDiagnosticReport(page);
      });
    } finally {
      await secondProject.cleanup();
      await seeded.cleanup();
    }
  });
});

test.describe("Phone More sheet and Hosts picker on narrow viewports", () => {
  test("narrow phone More sheet reaches every footer action", async ({ page }) => {
    await page.setViewportSize({ width: 220, height: 800 });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
    await gotoAppShell(page);
    await openCompactSidebar(page);
    await openPhoneMoreSheet(page);
    await expect(phoneMoreSheet(page)).toBeVisible();
    await expectPhoneMoreRows(page, [
      "Usage",
      "Archived",
      "Schedules",
      "Add project",
      "Help and support",
    ]);
  });

  test("short, narrow phone Hosts picker scrolls to last host, Add host, and Manage hosts", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 180, height: 360 });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
    await gotoAppShell(page);
    await addOfflineHostsAndReload(
      page,
      Array.from({ length: 10 }, (_, index) => ({
        serverId: `overflow-host-${index}`,
        label: `Overflow host ${index}`,
      })),
    );
    await openCompactSidebar(page);
    await openPhoneHostsPicker(page);
    const addHost = page.getByTestId("sidebar-host-add");
    await addHost.scrollIntoViewIfNeeded();
    await expect(page.getByTestId("sidebar-host-row-overflow-host-9")).toBeVisible();
    await expect(addHost).toBeInViewport();
    await addHost.click();
    await expect(page.getByText("Add connection", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText("Add connection", { exact: true })).toBeHidden();

    await openPhoneHostsPicker(page);
    await manageHostsButton(page).click();
    await expectHostsSettingsOpen(page);
  });
});

test.describe("Sidebar context menus and collapsed peek", () => {
  test.describe.configure({ timeout: 180_000 });

  test("right-clicking workspace and project rows opens their actions at the pointer", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "sidebar-context-menu-" });

    try {
      await gotoAppShell(page);

      await showWorkspaceHoverCard(page, workspace.workspaceId);
      await openWorkspaceContextMenu(page, workspace.workspaceId);
      await expectWorkspaceContextMenuActions(page, workspace.workspaceId);
      await expectWorkspaceContextMenuOwnsAttention(page);

      await closeWorkspaceContextMenu(page, workspace.workspaceId);
      await expectWorkspaceRowHoverCleared(page, workspace.workspaceId);
      await openProjectContextMenu(page, workspace.projectKey);
      await expectProjectContextMenuActions(page, workspace.projectKey);

      await closeProjectContextMenu(page, workspace.projectKey);
    } finally {
      await workspace.cleanup();
    }
  });

  test("collapsed sidebar containers keep only the open workspace row under folded headers", async ({
    page,
  }) => {
    const subject = await seedWorkspace({ repoPrefix: "collapsed-peek-", title: "Peek subject" });
    const agent = await subject.client.createAgent({
      provider: "mock",
      cwd: subject.repoPath,
      workspaceId: subject.workspaceId,
      title: "Peek agent",
      modeId: "load-test",
      model: "e2e-fast-stream",
      initialPrompt: "Please start a background shell command for 170000ms.",
    });
    const neighbour = await subject.client.createWorkspace({
      source: { kind: "directory", path: subject.repoPath, projectId: subject.projectId },
      title: "Peek neighbour",
    });
    const neighbourId = neighbour.workspace!.id;
    const pinned = await seedWorkspace({ repoPrefix: "collapsed-peek-pinned-", title: "Pinned" });
    await pinned.client.setWorkspacePinned(pinned.workspaceId, true);
    const projectKey = subject.projectKey;

    const expectRowStillAWorkspaceRow = async (workspaceId: string): Promise<void> => {
      const waitingCount = page.getByTestId(
        `sidebar-workspace-waiting-count-${getServerId()}:${workspaceId}`,
      );
      await expect(waitingCount).toHaveText("1");
      await expect(waitingCount.getByTestId("status-waiting-ring")).toBeVisible();
      const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
      await expect(
        page.getByTestId(`sidebar-workspace-menu-pin-${serverId}:${workspaceId}`),
      ).toBeVisible();
      await page.keyboard.press("Escape");
    };

    try {
      await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: agent.id });
      await expect(
        sidebarRow(page, subject.workspaceId).getByTestId("workspace-status-indicator-waiting"),
      ).toBeVisible({ timeout: 30_000 });

      await test.step("a folded project keeps the open working row", async () => {
        await toggleProjectGroup(page, projectKey);
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await expect(
          sidebarRow(page, subject.workspaceId).getByTestId("workspace-status-indicator-waiting"),
        ).toBeVisible();
        await expectRowStillAWorkspaceRow(subject.workspaceId);

        await toggleProjectGroup(page, projectKey);
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
        await expectOpenRowShownOnce(page, subject.workspaceId);
      });

      await test.step("a folded Workspaces section keeps it once, even over a folded project", async () => {
        await toggleSidebarSection(page, "workspaces");
        await expectSidebarSection(page, "workspaces", "closed");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await expectRowStillAWorkspaceRow(subject.workspaceId);

        await toggleSidebarSection(page, "workspaces");
        await toggleProjectGroup(page, projectKey);
        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);

        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await toggleProjectGroup(page, projectKey);
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
      });

      await test.step("a folded status group keeps it, and so does Workspaces", async () => {
        await selectSidebarGrouping(page, "status");
        await toggleStatusGroup(page, "waiting");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expectRowStillAWorkspaceRow(subject.workspaceId);

        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await toggleSidebarSection(page, "workspaces");
        await toggleStatusGroup(page, "waiting");
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
        await expectOpenRowShownOnce(page, subject.workspaceId);
      });

      await test.step("with no grouping, a folded Workspaces section keeps it", async () => {
        await selectSidebarGrouping(page, "none");
        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await toggleSidebarSection(page, "workspaces");
        await selectSidebarGrouping(page, "project");
      });

      await test.step("a folded Pinned section keeps its open row until another opens", async () => {
        await sidebarRow(page, pinned.workspaceId).click();
        await toggleSidebarSection(page, "pinned");
        await expectSidebarSection(page, "pinned", "closed");
        await expectOpenRowShownOnce(page, pinned.workspaceId);

        await sidebarRow(page, subject.workspaceId).click();
        await expect(sidebarRow(page, pinned.workspaceId)).toHaveCount(0);

        await toggleSidebarSection(page, "pinned");
        await expect(sidebarRow(page, pinned.workspaceId)).toHaveCount(1);
      });

      await test.step("a folded Workspaces section stays folded after a reload", async () => {
        await toggleSidebarSection(page, "workspaces");
        await page.reload();
        await expectSidebarSection(page, "workspaces", "closed");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);

        await toggleSidebarSection(page, "workspaces");
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
      });
    } finally {
      await pinned.cleanup();
      await subject.cleanup();
    }
  });
});
