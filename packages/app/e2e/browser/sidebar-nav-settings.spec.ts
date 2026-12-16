import { expect, test } from "../support/fixtures";
import type { Page } from "@playwright/test";
import { openAddProjectFlow, addProjectFlow } from "../support/helpers/add-project-flow";
import { installUsageReportsFixture } from "../support/helpers/usage-reports";
import {
  claudeAndCodexReports,
  expectPinnedUsage,
  openCompactSidebar,
  expectCompactSidebarOpen,
} from "../support/helpers/usage-sidebar-item";
import { gotoAppShell } from "../support/helpers/app";
import { openPhoneMoreSheet, phoneMoreRow } from "../support/helpers/phone-sidebar";
import {
  LEGACY_PLUGIN_ID,
  SHOWCASE_PLUGIN_ID,
  approveSidebarPluginsInUi,
  installSidebarPlugins,
} from "../support/helpers/plugin-sidebar-items";
import {
  expectFooterIconRow,
  expectFooterSeparator,
  hoverFooterAddProject,
  footerScreenshot,
  expectFooterItemHidden,
  expectFooterOrder,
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

async function showDeveloperToast(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.getElementById("error-toast")?.remove();
    const toast = document.createElement("div");
    toast.id = "error-toast";
    toast.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:white";
    // Expo renders its unnamed dismiss button in an open shadow root.
    const button = document.createElement("button");
    button.style.cssText = "width:24px;height:24px";
    button.addEventListener("click", () => toast.remove());
    toast.attachShadow({ mode: "open" }).appendChild(button);
    document.body.appendChild(toast);
  });
}

test("developer toasts leave concurrent sidebar layout checks uninterrupted", async ({ page }) => {
  await gotoAppShell(page);
  await showDeveloperToast(page);
  await expect(page.locator('[data-testid="sidebar-search"]:visible')).toBeVisible();
  await expect(page.locator('[data-testid="sidebar-global-new-workspace"]:visible')).toBeVisible();
  await expectFooterIconRow(page, { usageIcon: false });
  await expect(page.locator("#error-toast")).toBeHidden();
});

test("Usage is offered once: as the Usage item, or while it is off as the footer icon or a More row on a phone", async ({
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
  await footerScreenshot(page, "footer-desktop-with-rows");
  await hoverFooterAddProject(page);
  await footerScreenshot(page, "footer-desktop-add-project-tooltip");
  await openAddProjectFlow(page);
  await page.keyboard.press("Escape");
  await expect(addProjectFlow(page)).toBeHidden();
  await openSidebarNavSettings(page);
  await expectFooterSettingsKeys(page, ["usage"]);
  await setFooterItemVisible(page, "usage", false);
  await leaveSettings(page);
  await expectFooterSeparator(page, false);
  await expectFooterIconRow(page, { usageIcon: true });
  await footerScreenshot(page, "footer-desktop-without-rows");
  await page.setViewportSize({ width: 390, height: 844 });
  await openCompactSidebar(page);
  await expect(page.locator('[data-testid="sidebar-usage"]:visible')).toHaveCount(0);
  await openPhoneMoreSheet(page);
  await expect(phoneMoreRow(page, "Usage")).toBeVisible();
  await footerScreenshot(page, "more-compact-without-usage-item");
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
  await footerScreenshot(page, "more-compact-with-usage-item");
});

test.describe("Sidebar items in Appearance settings", () => {
  test("places Search and New workspace in the top bar and Schedules in the footer cleanly", async ({
    page,
  }) => {
    await gotoAppShell(page);

    await expect(page.locator('[data-testid="sidebar-search"]:visible')).toBeVisible();
    await expect(
      page.locator('[data-testid="sidebar-global-new-workspace"]:visible'),
    ).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-schedules"]:visible')).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-nav-drag-strip"]:visible')).toHaveCount(0);
    await expect(page.locator('[data-testid="sidebar-nav-separator"]:visible')).toHaveCount(0);

    await openSidebarNavSettings(page);
    await expect(page.getByTestId("sidebar-nav-section-header")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-nav-section-footer")).toBeVisible();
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
});

test.describe("Sidebar plugin header items in Appearance settings", () => {
  const deploysKey = `plugin:${SHOWCASE_PLUGIN_ID}:deploys`;
  const entryKey = `plugin:${LEGACY_PLUGIN_ID}:entry`;
  const hiddenKey = `plugin:${LEGACY_PLUGIN_ID}:hidden`;
  let cleanup: () => Promise<void>;

  test.beforeEach(async () => {
    ({ cleanup } = await installSidebarPlugins());
  });

  test.afterEach(async () => {
    await cleanup();
  });

  test("owner reorders and hides plugin header rows", async ({ page }) => {
    test.setTimeout(120_000);
    await gotoAppShell(page);
    await approveSidebarPluginsInUi(page);

    await test.step("the Header card lists plugin items", async () => {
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
    });

    await test.step("moving Legacy hidden above Legacy entry updates the sidebar", async () => {
      await expectSidebarNavSettingsOrder(page, [entryKey, hiddenKey]);
      await moveSidebarNavItemUp(page, hiddenKey);
      await expectSidebarNavSettingsOrder(page, [hiddenKey, entryKey]);
      await leaveSettings(page);
      await expectSidebarOrder(page, [hiddenKey, entryKey]);
      await expect(page.locator('[data-testid="sidebar-nav-separator"]:visible')).toHaveCount(1);
    });

    await test.step("turning Legacy entry off hides it and keeps across a reload", async () => {
      await openSidebarNavSettings(page);
      await setSidebarNavItemVisible(page, entryKey, false, "Legacy entry");
      await leaveSettings(page);
      await expectSidebarItemHidden(page, entryKey);
      await page.reload();
      await expect(page.locator('[data-testid="sidebar-settings"]:visible')).toBeVisible({
        timeout: 30_000,
      });
      await expectSidebarItemHidden(page, entryKey);
    });
  });
});

test.describe("Sidebar footer rows in Appearance settings", () => {
  const syncKey = `plugin:${SHOWCASE_PLUGIN_ID}:sync`;
  const brokenKey = `plugin:${SHOWCASE_PLUGIN_ID}:broken`;
  let cleanup: () => Promise<void>;

  test.beforeEach(async () => {
    ({ cleanup } = await installSidebarPlugins());
  });

  test.afterEach(async () => {
    await cleanup();
  });

  test("owner reorders and hides footer rows; the icon row stays fixed", async ({ page }) => {
    test.setTimeout(120_000);
    // The Usage item shows only with summary data.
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

    await test.step("the Footer card lists only the footer rows", async () => {
      await openSidebarNavSettings(page);
      await expect(page.getByTestId("sidebar-nav-section-footer-info")).toHaveAccessibleName(
        "About Footer",
      );
      await expectFooterSettingsKeys(page, ["usage", syncKey, brokenKey]);
      await leaveSettings(page);
      await expectFooterOrder(page, ["usage", syncKey]);
      await expectFooterIconRow(page, { usageIcon: false });
      await expectFooterSeparator(page, true);
    });

    await test.step("moving Sync up and hiding the Usage item changes the rows", async () => {
      await openSidebarNavSettings(page);
      await moveFooterItemUp(page, syncKey);
      await setFooterItemVisible(page, "usage", false);
      await expectFooterSettingsKeys(page, [syncKey, "usage", brokenKey]);
      await leaveSettings(page);
      await expectFooterItemHidden(page, "usage");
      await expect(
        page.locator(`[data-testid="plugin-sidebar-footer-${SHOWCASE_PLUGIN_ID}-sync"]:visible`),
      ).toBeVisible();
      await expectFooterIconRow(page, { usageIcon: true });
      await expectFooterSeparator(page, true);
    });

    await test.step("the rows keep that shape across a reload", async () => {
      await page.reload();
      await expect(
        page.locator(`[data-testid="plugin-sidebar-footer-${SHOWCASE_PLUGIN_ID}-sync"]:visible`),
      ).toBeVisible({ timeout: 30_000 });
      await expectFooterItemHidden(page, "usage");
      await expectFooterIconRow(page, { usageIcon: true });
      await expectFooterSeparator(page, true);
      await openSidebarNavSettings(page);
      await expectFooterSettingsKeys(page, [syncKey, "usage", brokenKey]);
    });
  });
});
