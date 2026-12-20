import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { gotoWorkspace, waitForTabBar } from "../support/helpers/launcher";
import {
  connectNewWorkspaceDaemonClient,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { getServerId } from "../support/helpers/server-id";
import {
  closeCompactSidebar,
  openCompactSettings,
  openSettingsHostSection,
} from "../support/helpers/settings";
import { openPhoneMoreSheet } from "../support/helpers/phone-sidebar";
import {
  expectFooterItemSetting,
  expectFooterSeparator,
  leaveSettings,
  openSidebarNavSettings,
  setFooterItemVisible,
} from "../support/helpers/sidebar-nav-settings";
import {
  installUsageReportsFixture,
  type UsageReportsFixture,
} from "../support/helpers/usage-reports";
import {
  claudeAndCodexReports,
  closeUsage,
  closeUsageFromBackdrop,
  dragSidebarOuterEdgeTo,
  closeUsageOptions,
  expectNoUsageItem,
  expectPinnedUsage,
  expectUsageItemHeldItsPlace,
  expectUsageEntryRow,
  expectUsageItemLoading,
  liftPressOpensUsage,
  openUsageFromEntryRow,
  pressUsageItem,
  recordUsageItemFramesFromLoad,
  seedUsagePins,
  expectSummaryInSidebar,
  expectUnpinnableRows,
  openCompactSidebar,
  openUsageFromIcon,
  openUsageFromPhoneMore,
  openUsageFromItem,
  pinRow,
  scrollUsageToWindow,
  setSummaryInSidebar,
  openUsageOptions,
  showUsageAs,
  togglePin,
  usageItem,
  usageModal,
  installTallUsageSource,
  expectEveryPinnedValueShown,
  expectPinnedValueCutOff,
  expectPinnedValueShown,
  resizeSidebarTo,
  usageReportsWithBalances,
} from "../support/helpers/usage-sidebar-item";
import { seedDockedSidebarWidth } from "../support/helpers/sidebar-footer-overflow";
import { seedSidebarFooterPreferences } from "../support/helpers/sidebar-nav-settings";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";
import { createTempGitRepo } from "../support/helpers/workspace";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";

const WIDE = { width: 1440, height: 900 };
const COMPACT = { width: 390, height: 844 };

type ScreenshotArea = { kind: "page" } | { kind: "footer" } | { kind: "element"; locator: Locator };

/** Set PASEO_QA_SCREENSHOT_DIR to keep QA screenshots of each state. */
async function qaScreenshot(page: Page, name: string, area: ScreenshotArea = { kind: "page" }) {
  const directory = process.env.PASEO_QA_SCREENSHOT_DIR;
  if (!directory) return;
  // Let sheet and drawer animations settle so the image shows the final state.
  await page.waitForTimeout(600);
  // Expo's fast-refresh indicator sits over the footer's Hosts icon.
  await page.addStyleTag({ content: ".__expo_fast_refresh { display: none !important; }" });
  const file = path.join(directory, `${name}.png`);
  if (area.kind === "element") {
    await area.locator.screenshot({ path: file });
    return;
  }
  const clip = area.kind === "footer" ? await footerClip(page) : undefined;
  await page.screenshot({ path: file, clip });
}

/** Includes summary rows above the fixed icon row. */
async function footerClip(page: Page) {
  return (await page.locator('[data-testid="sidebar-footer"]:visible').boundingBox())!;
}

async function setPageVisibility(page: Page, visibility: DocumentVisibilityState): Promise<void> {
  await page.evaluate((state) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => state === "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visibility);
}

/**
 * Flush React effects and settle in-flight daemon RPCs/pings before jumping the fake clock so
 * `page.clock.fastForward()` cannot time out a pending request (such as archive sync's
 * `subscription.release.request` on visibility change) and trigger a WebSocket reconnect.
 */
async function fastForwardUsageClock(
  page: Page,
  usage: UsageReportsFixture,
  ms: number,
): Promise<void> {
  const flushMacrotask = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const channel = new MessageChannel();
          channel.port1.addEventListener("message", () => resolve(), { once: true });
          channel.port1.start();
          channel.port2.postMessage(undefined);
        }),
    );
  await flushMacrotask();
  await flushMacrotask();
  await usage.waitForSettledTransport();
  await flushMacrotask();
  await page.clock.fastForward(ms);
}

test.describe("Usage item", () => {
  test("visible summary refreshes every five minutes without opening Usage", async ({ page }) => {
    let usedPct = 31;
    const usage = await installUsageReportsFixture(page, {
      lists: [
        () => [
          {
            ...claudeAndCodexReports()[0]!,
            report: {
              status: "available",
              windows: [
                { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct },
              ],
            },
          },
        ],
      ],
    });
    await page.clock.install();
    await page.setViewportSize(WIDE);
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    await gotoAppShell(page);
    await expectPinnedUsage(page, ["31% 5h"]);
    const startingUrl = page.url();
    await qaScreenshot(page, "usage-auto-refresh-initial", { kind: "footer" });
    const requestsBeforeRefresh = usage.listRequests();

    usedPct = 42;
    await fastForwardUsageClock(page, usage, 5 * 60_000);
    await qaScreenshot(page, "usage-auto-refresh-after-interval", { kind: "footer" });
    await expectPinnedUsage(page, ["42% 5h"]);
    await expect(usageModal(page)).toHaveCount(0);
    await expect(page).toHaveURL(startingUrl);
    expect(usage.listRequests()).toEqual([
      ...requestsBeforeRefresh,
      { forceRefresh: false, reportIds: undefined, agentId: undefined },
    ]);

    await setPageVisibility(page, "hidden");
    const requestsBeforeBackgrounding = usage.listRequests();
    usedPct = 47;
    await fastForwardUsageClock(page, usage, 5 * 60_000);
    expect(usage.listRequests()).toEqual(requestsBeforeBackgrounding);
    await expectPinnedUsage(page, ["42% 5h"]);
    await setPageVisibility(page, "visible");
    await fastForwardUsageClock(page, usage, 5 * 60_000);
    await expectPinnedUsage(page, ["47% 5h"]);
    expect(usage.listRequests()).toEqual([
      ...requestsBeforeBackgrounding,
      { forceRefresh: false, reportIds: undefined, agentId: undefined },
    ]);

    await page.setViewportSize(COMPACT);
    await expect(usageItem(page)).toHaveCount(0);
    const requestsBeforeHiding = usage.listRequests();
    await fastForwardUsageClock(page, usage, 5 * 60_000);
    expect(usage.listRequests()).toEqual(requestsBeforeHiding);

    await openCompactSidebar(page);
    await expect(page.getByTestId("agent-list-backdrop")).toBeVisible();
    await expectPinnedUsage(page, ["47% 5h"]);
    usedPct = 53;
    await fastForwardUsageClock(page, usage, 5 * 60_000);
    await expectPinnedUsage(page, ["53% 5h"]);
    await expect(usageModal(page)).toHaveCount(0);

    await page.setViewportSize(WIDE);
    await openSidebarNavSettings(page);
    await setFooterItemVisible(page, "usage", false);
    await leaveSettings(page);
    await expectNoUsageItem(page);
    const requestsBeforeDisabling = usage.listRequests();
    await fastForwardUsageClock(page, usage, 5 * 60_000);
    expect(usage.listRequests()).toEqual(requestsBeforeDisabling);
  });

  test("Usage settings do not poll reports while the sidebar is inactive", async ({ page }) => {
    const usage = await installUsageReportsFixture(page, {
      lists: [() => claudeAndCodexReports()],
    });
    await page.clock.install();
    await page.setViewportSize(COMPACT);
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    await gotoAppShell(page);
    await openCompactSettings(page, buildNewWorkspaceRoute({ serverId: getServerId() }));
    await openSettingsHostSection(page, getServerId(), "usage");
    await expect(page.getByTestId("usage-card").getByText("31% used")).toBeVisible();
    await expect(usageItem(page)).toHaveCount(0);
    const requestsBeforeWaiting = usage.listRequests();

    await fastForwardUsageClock(page, usage, 5 * 60_000);
    expect(usage.listRequests()).toEqual(requestsBeforeWaiting);
    await expect(page.getByTestId("usage-card").getByText("31% used")).toBeVisible();
  });

  test("phone Usage lives in More when summary is off, and in the sidebar without duplication when on", async ({
    page,
  }) => {
    await page.setViewportSize(COMPACT);
    await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
    await gotoAppShell(page);
    await openCompactSidebar(page);
    const startingUrl = page.url();

    await test.step("with summary off, More's Usage row opens a sheet without leaving the current screen", async () => {
      await openUsageFromPhoneMore(page);
      await expect(usageModal(page).getByText("Claude", { exact: true })).toBeVisible();
      await expect(page).toHaveURL(startingUrl);
      await qaScreenshot(page, "compact-usage-icon-sheet");
      await setSummaryInSidebar(page, true);
      await closeUsageFromBackdrop(page);
    });

    await test.step("with summary enabled, the sidebar strip shows live numbers and More omits Usage", async () => {
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await openPhoneMoreSheet(page);
      await expect(
        page.getByTestId("sidebar-more-sheet-content").getByTestId("sidebar-usage"),
      ).toHaveCount(0);
      await expect(
        page.getByTestId("sidebar-more-sheet-content").getByTestId("sidebar-usage-icon"),
      ).toHaveCount(0);
      await page
        .getByRole("button", { name: "Bottom sheet backdrop" })
        .first()
        .click({ position: { x: 12, y: 12 } });
      await openUsageFromItem(page);
      await expect(usageModal(page).getByText("Codex", { exact: true })).toBeVisible();
      await expect(page).toHaveURL(startingUrl);
      await qaScreenshot(page, "compact-usage-summary-sheet");
      await closeUsageFromBackdrop(page);
    });

    await test.step("reopening the sidebar after closing Usage keeps the live summary", async () => {
      await closeCompactSidebar(page);
      await openCompactSidebar(page);
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await openUsageFromItem(page);
      await expect(usageModal(page)).toBeVisible();
    });
  });

  test("on desktop Usage opens as a dialog over the workspace and closes back to it", async ({
    page,
  }) => {
    const repo = await createTempGitRepo("usage-modal-");
    const client = await connectNewWorkspaceDaemonClient();
    try {
      const project = await openProjectViaDaemon(client, repo.path);
      await page.setViewportSize(WIDE);
      await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
      await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
      await gotoWorkspace(page, project.workspaceId);
      const workspaceUrl = page.url();

      await test.step("the summary opens a dialog over the workspace", async () => {
        await openUsageFromItem(page);
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByText("Claude", { exact: true })).toBeVisible();
        await expect(
          dialog.getByRole("button", { name: "Refresh all", exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(workspaceUrl);
        await qaScreenshot(page, "desktop-usage-dialog");
      });

      await test.step("Close returns to the same workspace", async () => {
        await closeUsage(page);
        await expect(page).toHaveURL(workspaceUrl);
        await waitForTabBar(page);
      });

      await test.step("the Usage item opens it again, and Escape closes it", async () => {
        await openUsageFromItem(page);
        await page.keyboard.press("Escape");
        await expect(usageModal(page)).toHaveCount(0);
        await expect(page).toHaveURL(workspaceUrl);
      });
    } finally {
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    }
  });

  const layouts = {
    desktop: { viewport: WIDE, showSidebar: async (_page: Page) => {} },
    compact: {
      viewport: COMPACT,
      showSidebar: async (page: Page) => {
        await openCompactSidebar(page);
      },
    },
  };
  for (const [size, { viewport, showSidebar }] of Object.entries(layouts)) {
    test(`long usage reports scroll between their first and last windows on ${size}`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const source = await installTallUsageSource();
      try {
        await page.setViewportSize(viewport);
        await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
        await gotoAppShell(page);
        await showSidebar(page);
        await expect(usageItem(page)).toBeInViewport();
        await openUsageFromItem(page);
        const content = usageModal(page);
        await expect(content.getByText("Window 20", { exact: true })).toHaveCount(1);
        await waitForSettledPosition(content);
        await expect(content.getByText("Window 20", { exact: true })).not.toBeInViewport();
        await qaScreenshot(page, `${size}-usage-scroll-top`);
        await scrollUsageToWindow(page, "Window 20");
        await expect(content.getByText("Window 20", { exact: true })).toBeInViewport();
        await qaScreenshot(page, `${size}-usage-scroll-bottom`);
        await scrollUsageToWindow(page, "Window 1");
        await expect(content.getByText("Window 20", { exact: true })).not.toBeInViewport();
      } finally {
        await source.cleanup();
      }
    });
  }
  test("pinned windows show in the sidebar, follow the used/remaining toggle and persist", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const serverId = getServerId();
    await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
    await page.setViewportSize(WIDE);
    await gotoAppShell(page);
    const screen = page.getByTestId(`usage-host-${serverId}`);

    await test.step("a fresh device shows default windows in the sidebar automatically", async () => {
      // The Usage item starts on by default on every layout.
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await qaScreenshot(page, "desktop-footer-defaults", { kind: "footer" });
      await openSidebarNavSettings(page);
      await expectFooterItemSetting(page, "usage", true);
      await qaScreenshot(page, "desktop-settings-sidebar-footer");
      await page.setViewportSize(COMPACT);
      await expect(page.getByTestId("sidebar-nav-section-listTop")).toHaveCount(0);
      await gotoAppShell(page);
      await openCompactSidebar(page);
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await qaScreenshot(page, "compact-footer-defaults");
      await page.setViewportSize(WIDE);
      await gotoAppShell(page);
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await openUsageFromItem(page);
      await qaScreenshot(page, "default-pins-card");
      await expect(pinRow(screen, "Claude", "Session")).toBeChecked();
      await expect(pinRow(screen, "Claude", "Weekly")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Session")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Weekly")).toBeChecked();
    });

    await test.step("pinning Claude 5-hour and Codex weekly shows both in the Usage item", async () => {
      await expect(screen.getByText("Claude", { exact: true })).toBeVisible({ timeout: 10_000 });
      // One host: Settings has no Host row, and the title no host under it.
      await expect(page.getByTestId("usage-modal-host")).toHaveCount(0);
      await openUsageOptions(page);
      await expect(page.getByTestId("usage-options-host")).toHaveCount(0);
      await closeUsageOptions(page);
      await togglePin(screen, "Claude", "Weekly");
      await expectPinnedUsage(page, ["31% 5h", "7% 5h", "12% wk"]);
      await expect(pinRow(screen, "Claude", "Session")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Session")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Weekly")).toBeChecked();
      await qaScreenshot(page, "default-pins-after-one-toggle");
      await togglePin(screen, "Codex", "Session");
      await expectPinnedUsage(page, ["31% 5h", "12% wk"]);
      await expect(usageItem(page)).not.toHaveText("Usage");
      await qaScreenshot(page, "desktop-footer-pins", { kind: "footer" });
      await expect(page.getByRole("button", { name: "Refresh all", exact: true })).toBeVisible();
      await qaScreenshot(page, "usage-card-refresh", {
        kind: "element",
        locator: screen.getByTestId("usage-report-claude:default"),
      });
    });

    await test.step("remaining flips the Usage item and the Usage modal", async () => {
      await showUsageAs(page, "remaining");
      await expectPinnedUsage(page, ["69% 5h", "88% wk"]);
      await expect(usageItem(page)).toHaveAccessibleName(/Claude .*69% left, Codex .*88% left/);
      await expect(
        screen.getByTestId("usage-report-claude:default").getByText("69% left"),
      ).toBeVisible();
      await expect(
        screen.getByTestId("usage-report-codex:default").getByText("88% left"),
      ).toBeVisible();
    });

    await test.step("on a phone the Usage item opens a bottom sheet", async () => {
      await closeUsage(page);
      await page.setViewportSize(COMPACT);
      await openCompactSidebar(page);
      await expect(usageItem(page)).toBeInViewport();
      await expectPinnedUsage(page, ["69% 5h", "88% wk"]);
      await qaScreenshot(page, "compact-footer");
      await openUsageFromItem(page);
      const sheet = usageModal(page);
      await expect(sheet.getByText("Codex", { exact: true })).toBeInViewport();
      await expect(sheet.getByText("88% left")).toBeVisible();
      await expect(pinRow(sheet, "Claude", "Session")).toBeChecked();
      await expect(pinRow(sheet, "Claude", "Weekly")).not.toBeChecked();
      // The row reads its window, percent and reset; the checkbox state says it is pinned.
      await expect(pinRow(sheet, "Claude", "Session")).toHaveAccessibleName(
        /^Pin Claude Session, \d+% left( · .+)?$/,
      );
      // Settings opens a second sheet; closing it restores the Usage sheet underneath.
      await expect(page.locator('[data-testid="usage-options-menu"]:visible')).toBeVisible();
      await expect(page.locator('[data-testid="usage-refresh-all"]:visible')).toBeVisible();
      await openUsageOptions(page);
      await expect(page.getByTestId("usage-display-remaining")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await qaScreenshot(page, "compact-settings-expanded");
      await closeUsageOptions(page);
      await expect(sheet.getByTestId("usage-display-used")).toHaveCount(0);
      await expect(sheet).toBeVisible();
      await waitForSettledPosition(sheet);
      const sheetBox = (await sheet.boundingBox())!;
      // The sheet leaves the screen above it as its backdrop.
      expect(sheetBox.y).toBeGreaterThanOrEqual(COMPACT.height * 0.2);
      expect(sheetBox.width).toBeGreaterThan(COMPACT.width * 0.8);
      await qaScreenshot(page, "compact-sheet");
      await closeUsageFromBackdrop(page);
      await page.setViewportSize(WIDE);
    });

    await test.step("a reload keeps the pins and the toggle", async () => {
      await page.reload();
      await expectPinnedUsage(page, ["69% 5h", "88% wk"]);
      await openUsageFromItem(page);
      await openUsageOptions(page);
      await expect(page.getByTestId("usage-display-remaining")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await qaScreenshot(page, "usage-settings-expanded");
      await closeUsageOptions(page);
    });

    await test.step("the Settings usage section shares the pins and the toggle", async () => {
      const workspaceUrl = page.url();
      await closeUsage(page);
      await openSettings(page);
      await openSettingsHostSection(page, serverId, "usage");
      const section = page.getByTestId("usage-card");
      await expect(section.getByText("69% left")).toBeVisible({ timeout: 10_000 });
      await expect(pinRow(section, "Codex", "Weekly")).toBeChecked();
      await page.goto(workspaceUrl);
      await openUsageFromItem(page);
      await expect(screen.getByText("Claude", { exact: true })).toBeVisible({ timeout: 10_000 });
    });

    await test.step("unpinning everything leaves a plain Usage row, after a reload too", async () => {
      await togglePin(screen, "Claude", "Session");
      await togglePin(screen, "Codex", "Weekly");
      await expectUsageEntryRow(page);
      await page.reload();
      await openUsageFromEntryRow(page);
      await expect(screen.getByText("88% left")).toBeVisible({ timeout: 10_000 });
      await expectUsageEntryRow(page);
      await expect(pinRow(screen, "Claude", "Session")).not.toBeChecked();
      await expect(pinRow(screen, "Claude", "Weekly")).not.toBeChecked();
      await expect(pinRow(screen, "Codex", "Session")).not.toBeChecked();
      await expect(pinRow(screen, "Codex", "Weekly")).not.toBeChecked();
      await qaScreenshot(page, "explicit-empty-pins-after-reload");
      await closeUsage(page);
    });

    await test.step("Settings > Sidebar lists the Usage item", async () => {
      await openSidebarNavSettings(page);
      const footer = page.getByTestId("sidebar-nav-section-footer");
      await expect(
        footer.getByTestId("sidebar-nav-item-usage").getByText("Usage", { exact: true }),
      ).toBeVisible();
      await qaScreenshot(page, "settings-sidebar-footer", { kind: "element", locator: footer });
      await leaveSettings(page);
    });
  });
});

/** A report list held back until `release` runs, like a slow source on a cold load. */
function heldReports(reports: UsageReportEntry[]) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { response: { stream: [held, ...reports] }, release: () => release() };
}

/** A list whose first report arrives on its own, ahead of the rest, like one fast source. */
function reportsInTwoParts(reports: UsageReportEntry[]) {
  const [first, ...rest] = reports;
  const firstPart = heldReports([]);
  const secondPart = heldReports([]);
  return {
    response: {
      stream: [firstPart.response.stream[0]!, first!, secondPart.response.stream[0]!, ...rest],
    },
    releaseFirst: firstPart.release,
    releaseRest: secondPart.release,
  };
}

test("the Usage item holds its place from the first frame while reports load", async ({ page }) => {
  const reports = heldReports(claudeAndCodexReports());
  await installUsageReportsFixture(page, { lists: [() => reports.response] });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await recordUsageItemFramesFromLoad(page);
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);

  await test.step("while reports load, a placeholder holds the summary's place", async () => {
    await expectUsageItemLoading(page);
    await qaScreenshot(page, "usage-item-loading", { kind: "footer" });
  });

  await test.step("the summary lands in the placeholder's place, under a tap in progress", async () => {
    await pressUsageItem(page);
    reports.release();
    await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
    await expectUsageItemHeldItsPlace(page, "summary");
    await qaScreenshot(page, "usage-item-loaded", { kind: "footer" });
  });

  await test.step("the tap started on the placeholder opens Usage", async () => {
    await liftPressOpensUsage(page);
  });
});

test("on a phone the sidebar Usage strip shows loading, then transitions to the summary with 0px shift", async ({
  page,
}) => {
  const reports = heldReports(claudeAndCodexReports());
  await installUsageReportsFixture(page, { lists: [() => reports.response] });
  await page.setViewportSize(COMPACT);
  await gotoAppShell(page);
  await openCompactSidebar(page);

  const workspacesHeader = page
    .locator('[data-testid="sidebar-workspaces-section-header"]:visible')
    .first();
  const loadingHeaderTop = (await workspacesHeader.boundingBox())!.y;

  await test.step("while reports load, the strip shows the loading placeholder", async () => {
    await expectUsageItemLoading(page);
  });

  await test.step("once every report is in, the summary replaces it without shifting Workspaces", async () => {
    reports.release();
    await expectPinnedUsage(page, [/^31%/, /^54%/, /^7%/, /^12%/]);
    await expect(usageItem(page)).not.toHaveAttribute("aria-busy", "true");
    await expect(usageItem(page).getByTestId("sidebar-usage-skeleton")).toHaveCount(0);
    const loadedHeaderTop = (await workspacesHeader.boundingBox())!.y;
    expect(loadedHeaderTop).toBe(loadingHeaderTop);
  });

  await test.step("the summary opens Usage as a sheet", async () => {
    await usageItem(page).click();
    await expect(usageModal(page)).toBeVisible();
  });
});

test("a summary that wrapped onto two lines holds both while it loads again", async ({ page }) => {
  const reports = reportsInTwoParts(usageReportsWithBalances());
  const noData = heldReports([]);
  await installUsageReportsFixture(page, {
    lists: [
      () => usageReportsWithBalances(),
      () => reports.response,
      () => [],
      () => noData.response,
    ],
  });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await seedUsagePins(page, [
    { sourceId: "claude", windowId: "five_hour" },
    { sourceId: "claude", windowId: "weekly" },
    { sourceId: "claude", balanceId: "extra_usage_monthly" },
    { sourceId: "codex", windowId: "session" },
    { sourceId: "codex", windowId: "weekly" },
    { sourceId: "codex", balanceId: "credits" },
    { sourceId: "cursor", windowId: "plan_usage" },
    { sourceId: "openrouter", balanceId: "spend_daily" },
  ]);
  await seedDockedSidebarWidth(page, 300);
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);
  const twoLines = ["31%", "54%", "$14/$50", "7%", "12%", "420", "47%", "$1.25"];
  await expectPinnedUsage(page, twoLines);
  await expectEveryPinnedValueShown(page);

  await recordUsageItemFramesFromLoad(page);
  await page.reload();
  await expectUsageItemLoading(page);
  await qaScreenshot(page, "usage-item-loading-two-lines", { kind: "footer" });
  // The first source alone is not the summary: the item keeps loading until the list is complete.
  reports.releaseFirst();
  await expectUsageItemLoading(page);
  reports.releaseRest();
  await expectPinnedUsage(page, twoLines);
  await expectUsageItemHeldItsPlace(page, "summary");

  await test.step("once nothing pinned has data, the next load reserves the Usage row", async () => {
    await page.reload();
    await expectUsageEntryRow(page);
    await page.reload();
    await expectUsageItemLoading(page);
    noData.release();
    await expectUsageEntryRow(page);
    await expectUsageItemHeldItsPlace(page, "entry");
  });
});

test("without summary data the Usage item is a Usage row that opens Usage", async ({ page }) => {
  const reports = heldReports([
    {
      id: "alpha:a",
      account: {},
      fetchedAt: new Date().toISOString(),
      sourceId: "alpha",
      sourceLabel: "Alpha plan",
      report: {
        status: "unavailable",
        problem: { kind: "no_quota", detail: "No active coding plan" },
      },
    },
  ]);
  await installUsageReportsFixture(page, { lists: [() => reports.response] });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await recordUsageItemFramesFromLoad(page);
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);
  await expectUsageItemLoading(page);
  await pressUsageItem(page);
  reports.release();
  await expectUsageEntryRow(page);
  await expectUsageItemHeldItsPlace(page, "entry");
  await test.step("a tap started on the placeholder opens Usage from the Usage row", async () => {
    await liftPressOpensUsage(page);
    await closeUsage(page);
  });
  await expectFooterSeparator(page, true);
  await qaScreenshot(page, "desktop-footer-no-summary", { kind: "footer" });
  await openUsageFromEntryRow(page);
});

test("the Usage Settings switch turns the sidebar summary and pins off and back on", async ({
  page,
}) => {
  const serverId = getServerId();
  await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);
  const screen = page.getByTestId(`usage-host-${serverId}`);
  const claude = screen.getByTestId("usage-report-claude:default");

  await test.step("on by default: the Usage item and pins appear", async () => {
    await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
    await openUsageFromItem(page);
    await expect(pinRow(screen, "Claude", "Weekly")).toBeChecked();
    await togglePin(screen, "Claude", "Weekly");
    await expectPinnedUsage(page, ["31% 5h", "7% 5h", "12% wk"]);
    await qaScreenshot(page, "usage-summary-on");
  });

  await test.step("off: no Usage item, and rows that do not pin", async () => {
    await setSummaryInSidebar(page, false);
    await expectNoUsageItem(page);
    await expect(claude.getByText("Session", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expectUnpinnableRows(claude);
    await expectUnpinnableRows(screen.getByTestId("usage-report-codex:default"));
    await expectSummaryInSidebar(page, false);
    await qaScreenshot(page, "usage-summary-off");
  });

  await test.step("after a reload, turning it back on brings back the saved pins", async () => {
    await page.reload();
    await openUsageFromIcon(page);
    await expectSummaryInSidebar(page, false);
    await expect(claude.getByText("Session", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expectUnpinnableRows(claude);
    await setSummaryInSidebar(page, true);
    await expectPinnedUsage(page, ["31% 5h", "7% 5h", "12% wk"]);
    await expect(pinRow(screen, "Claude", "Session")).toBeChecked();
    await expect(pinRow(screen, "Claude", "Weekly")).not.toBeChecked();
  });
});

test("released hosts supply source logos through the client conversion", async ({ page }) => {
  await installUsageReportsFixture(page, {
    lists: [() => claudeAndCodexReports()],
    providerUsageListOnly: true,
  });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);
  await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
  // Source logos are decorative SVGs with no accessible role. Their path data distinguishes
  // the source artwork from the fallback gauge.
  const claudePath = /<path[^>]* d="([^"]+)"/.exec(claudeAndCodexReports()[0]!.icon!)![1]!;
  const codexPath = /<path[^>]* d="([^"]+)"/.exec(claudeAndCodexReports()[1]!.icon!)![1]!;
  const summary = usageItem(page).getByTestId("sidebar-usage-source");
  await expect(summary.nth(0).locator("svg path").first()).toHaveAttribute("d", claudePath);
  await expect(summary.nth(1).locator("svg path").first()).toHaveAttribute("d", codexPath);
  await qaScreenshot(page, "released-host-footer", { kind: "footer" });
  await openUsageFromItem(page);
  const screen = page.getByTestId(`usage-host-${getServerId()}`);
  await expect(
    screen.getByTestId("usage-report-claude").locator("svg path").first(),
  ).toHaveAttribute("d", claudePath);
  await expect(
    screen.getByTestId("usage-report-codex").locator("svg path").first(),
  ).toHaveAttribute("d", codexPath);
  await qaScreenshot(page, "released-host-usage-modal");
});

test("hidden usage sends no requests until opened", async ({ page }) => {
  test.setTimeout(180_000);
  const usage = await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);
  await expectNoUsageItem(page);
  await expect(page.locator('[data-testid="sidebar-usage-icon"]:visible')).toBeVisible({
    timeout: 90_000,
  });
  await openSidebarNavSettings(page);
  await expectFooterItemSetting(page, "usage", false);
  await leaveSettings(page);
  expect(usage.listRequests()).toHaveLength(0);
  await openUsageFromIcon(page);
  await usage.waitForListRequests(1);
  expect(usage.listRequests()).toHaveLength(1);
});

test("visible usage summary requests reports on load by default", async ({ page }) => {
  test.setTimeout(180_000);
  const usage = await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);
  await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
  expect(usage.listRequests()).toHaveLength(1);
});

test("sidebar usage falls back to period shorthands before dropping all labels", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const [claude, codex] = claudeAndCodexReports();
  const fetchedAt = new Date().toISOString();
  await installUsageReportsFixture(page, {
    lists: [
      () => [
        {
          ...codex!,
          report: {
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 97 },
            ],
          },
        },
        {
          ...claude!,
          report: {
            status: "available",
            windows: [
              { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 100 },
              { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 14 },
              {
                id: "weekly_model_opus",
                label: "Weekly · Opus",
                shortLabel: "wk Opus",
                summary: true,
                usedPct: 22,
              },
            ],
          },
        },
        {
          id: "antigravity:default",
          account: {},
          fetchedAt,
          sourceId: "antigravity",
          sourceLabel: "Antigravity",
          report: {
            status: "available",
            windows: [
              {
                id: "gemini-weekly",
                label: "Gemini Models · Weekly",
                shortLabel: "Gemini wk",
                summary: true,
                usedPct: 6,
              },
              {
                id: "gemini-5h",
                label: "Gemini Models · 5h",
                shortLabel: "Gemini 5h",
                summary: true,
                usedPct: 20,
              },
            ],
          },
        },
      ],
    ],
  });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await seedDockedSidebarWidth(page, 432);
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);

  await expectPinnedUsage(page, ["6% wk", "20% 5h", "100% 5h", "14% wk", "22% wk", "97% wk"]);

  await dragSidebarOuterEdgeTo(page, 600);
  await expectPinnedUsage(page, [
    "6% Gemini wk",
    "20% Gemini 5h",
    "100% 5h",
    "14% wk",
    "22% wk Opus",
    "97% wk",
  ]);

  await dragSidebarOuterEdgeTo(page, 300);
  await expectPinnedUsage(page, ["6%", "20%", "100%", "14%", "22%", "97%"]);
});

test("numbered fields pin from Usage and wrap onto a second line once values alone overflow", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await installUsageReportsFixture(page, { lists: [() => usageReportsWithBalances()] });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await seedDockedSidebarWidth(page, 600);
  await page.setViewportSize(WIDE);
  await gotoAppShell(page);
  const screen = page.getByTestId(`usage-host-${getServerId()}`);

  await test.step("balances start unpinned and text details never pin", async () => {
    await expect(usageItem(page)).toHaveAccessibleName(/Claude .*Session 31% used/);
    await openUsageFromItem(page);
    const claude = screen.getByTestId("usage-report-claude:default");
    await expect(pinRow(claude, "Claude", "Extra usage")).not.toBeChecked();
    // Session, Weekly and the extra usage spend pin; "Extra usage: Enabled" is text.
    await expect(claude.getByRole("checkbox")).toHaveCount(3);
    await expect(claude.getByText("Enabled", { exact: true })).toBeVisible();
    await expect(pinRow(screen, "OpenRouter", "Spent today \\(UTC\\)")).not.toBeChecked();
  });

  await test.step("pinning credits and spend shows their amounts in the sidebar", async () => {
    await expect(pinRow(screen, "Claude", "Extra usage")).toHaveAccessibleName(
      "Pin Claude Extra usage, $14.00 / $50.00",
    );
    await togglePin(screen, "Claude", "Extra usage");
    await togglePin(screen, "Codex", "Credits");
    await togglePin(screen, "Cursor", "Plan usage");
    await togglePin(screen, "OpenRouter", "Spent today \\(UTC\\)");
    await expect(usageItem(page)).toHaveAccessibleName(
      /Extra usage \$14\.00 \/ \$50\.00, .*Credits 420 left, .*Plan usage \$23\.50 \/ \$50\.00, .*Spent today \(UTC\) \$1\.25$/,
    );
    await closeUsage(page);
  });

  await test.step("a reload keeps the pinned balances", async () => {
    await page.reload();
    await openUsageFromItem(page);
    await expect(pinRow(screen, "Codex", "Credits")).toBeChecked();
    await expect(pinRow(screen, "Claude", "Extra usage")).toBeChecked();
    await closeUsage(page);
  });

  await test.step("a narrow sidebar wraps the values onto a second line instead of cutting them off", async () => {
    await resizeSidebarTo(page, 300);
    await expectPinnedUsage(page, [
      "31%",
      "54%",
      "$14/$50",
      "7%",
      "12%",
      "420",
      "47%",
      "$23.50/$50",
      "$1.25",
    ]);
    await expectEveryPinnedValueShown(page);
  });

  await test.step("the summary stops at two lines, so accounts past them are cut off", async () => {
    await resizeSidebarTo(page, 0);
    await expectPinnedValueShown(page, "$14/$50");
    await expectPinnedValueShown(page, "420");
    await expectPinnedValueCutOff(page, "$1.25");
    await resizeSidebarTo(page, 300);
  });

  await test.step("unpinning a balance takes it out of the sidebar", async () => {
    await openUsageFromItem(page);
    await togglePin(screen, "Codex", "Credits");
    await expectPinnedUsage(page, [
      "31%",
      "54%",
      "$14/$50",
      "7%",
      "12%",
      "47%",
      "$23.50/$50",
      "$1.25",
    ]);
  });
});

test("pushed status.usage_report_changed updates sidebar summary and open Usage modal without polling", async ({
  page,
}) => {
  const [claude] = claudeAndCodexReports();
  const initialFetchedAt = new Date(Date.now() - 60_000).toISOString();
  const usage = await installUsageReportsFixture(page, {
    lists: [
      () => [
        {
          ...claude!,
          fetchedAt: initialFetchedAt,
          successfulAt: initialFetchedAt,
          report: {
            status: "available",
            windows: [
              { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 31 },
              { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 54 },
            ],
          },
        },
      ],
    ],
  });
  await page.setViewportSize(WIDE);
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await gotoAppShell(page);
  await expectPinnedUsage(page, ["31% 5h", "54% wk"]);
  await usage.waitForUsageReportSubscription();

  await openUsageFromItem(page);
  const modal = usageModal(page);
  await expect(modal.getByText("31% used")).toBeVisible();
  const requestsBeforePush = usage.listRequests();

  const updatedAt = new Date().toISOString();
  usage.pushReportUpdate({
    ...claude!,
    fetchedAt: updatedAt,
    successfulAt: updatedAt,
    report: {
      status: "available",
      windows: [
        { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 64 },
        { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 54 },
      ],
    },
  });
  await expectPinnedUsage(page, ["64% 5h", "54% wk"]);
  await expect(modal.getByText("64% used")).toBeVisible();
  expect(usage.listRequests()).toEqual(requestsBeforePush);
});

test("a pushed report for one source does not postpone the five-minute poll of other sources", async ({
  page,
}) => {
  const [claude, codex] = claudeAndCodexReports();
  let codexUsedPct = 7;
  let listFetchedAt = "2026-11-28T10:00:00.000Z";
  const usage = await installUsageReportsFixture(page, {
    lists: [
      () => [
        {
          ...claude!,
          fetchedAt: listFetchedAt,
          report: {
            status: "available",
            windows: [
              { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 31 },
            ],
          },
        },
        {
          ...codex!,
          fetchedAt: listFetchedAt,
          report: {
            status: "available",
            windows: [
              {
                id: "five_hour",
                label: "Session",
                shortLabel: "5h",
                summary: true,
                usedPct: codexUsedPct,
              },
            ],
          },
        },
      ],
    ],
  });
  await page.clock.install();
  await page.setViewportSize(WIDE);
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await gotoAppShell(page);
  await expectPinnedUsage(page, ["31% 5h", "7% 5h"]);
  await usage.waitForUsageReportSubscription();
  const initialRequests = usage.listRequests();

  // Push a Claude update 2 minutes into the 5-minute poll window.
  await fastForwardUsageClock(page, usage, 2 * 60_000);
  const pushedAt = "2026-11-28T10:02:00.000Z";
  usage.pushReportUpdate({
    ...claude!,
    fetchedAt: pushedAt,
    successfulAt: pushedAt,
    report: {
      status: "available",
      windows: [
        { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 64 },
      ],
    },
  });
  await expectPinnedUsage(page, ["64% 5h", "7% 5h"]);
  expect(usage.listRequests()).toEqual(initialRequests);

  // Only 3 minutes later (t = 5m from initial fetch), the scheduled poll still runs for Codex.
  codexUsedPct = 19;
  listFetchedAt = "2026-11-28T10:05:00.000Z";
  await fastForwardUsageClock(page, usage, 3 * 60_000);
  await expectPinnedUsage(page, ["31% 5h", "19% 5h"]);
  expect(usage.listRequests()).toHaveLength(initialRequests.length + 1);
});

test("hiding and showing the sidebar preserves the five-minute poll schedule and failed reports retry after one minute", async ({
  page,
}) => {
  const [claude] = claudeAndCodexReports();
  let mode: "ok" | "error" = "ok";
  let usedPct = 31;
  const usage = await installUsageReportsFixture(page, {
    lists: [
      () => [
        {
          ...claude!,
          fetchedAt: new Date().toISOString(),
          report:
            mode === "error"
              ? { status: "error", error: "Temporary 503" }
              : {
                  status: "available",
                  windows: [
                    { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct },
                  ],
                },
        },
      ],
    ],
  });
  await page.clock.install();
  await page.setViewportSize(WIDE);
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await gotoAppShell(page);
  await expectPinnedUsage(page, ["31% 5h"]);
  const initialRequests = usage.listRequests();

  // Hide and reopen the sidebar within the stale window: no extra fetch starts on remount,
  // and the original 5-minute poll slot fires on time rather than restarting from zero.
  await fastForwardUsageClock(page, usage, 20_000);
  await page.setViewportSize(COMPACT);
  await expect(usageItem(page)).toHaveCount(0);
  await fastForwardUsageClock(page, usage, 15_000);
  await openCompactSidebar(page);
  await openPhoneMoreSheet(page);
  await expectPinnedUsage(page, ["31% 5h"]);
  expect(usage.listRequests()).toEqual(initialRequests);

  usedPct = 44;
  await fastForwardUsageClock(page, usage, 4 * 60_000 + 25_000);
  await expectPinnedUsage(page, ["44% 5h"]);
  expect(usage.listRequests()).toHaveLength(initialRequests.length + 1);

  // When a report enters error state, the app retries after 1 minute instead of waiting 5 minutes.
  mode = "error";
  await fastForwardUsageClock(page, usage, 5 * 60_000);
  const requestsAfterError = usage.listRequests();
  expect(requestsAfterError).toHaveLength(initialRequests.length + 2);

  mode = "ok";
  usedPct = 58;
  await fastForwardUsageClock(page, usage, 60_000);
  await expectPinnedUsage(page, ["58% 5h"]);
  expect(usage.listRequests()).toHaveLength(requestsAfterError.length + 1);
});
