import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { UsageReport, UsageReportEntry } from "@getpaseo/protocol/messages";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { gate } from "../support/helpers/context-window";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { gotoWorkspace, waitForTabBar } from "../support/helpers/launcher";
import {
  connectNewWorkspaceDaemonClient,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { openPhoneMoreSheet } from "../support/helpers/phone-sidebar";
import { getServerId } from "../support/helpers/server-id";
import {
  closeCompactSidebar,
  openCompactSettings,
  openSettingsHostSection,
  openSettingsSection,
} from "../support/helpers/settings";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";
import { seedDockedSidebarWidth } from "../support/helpers/sidebar-footer-overflow";
import {
  expectFooterItemSetting,
  expectFooterSeparator,
  leaveSettings,
  openSidebarNavSettings,
  seedSidebarFooterPreferences,
  setFooterItemVisible,
} from "../support/helpers/sidebar-nav-settings";
import {
  expectCodexReportedWindows,
  expectLoginUsageFreshness,
  hoverUsageWindow,
  installCodexWindowUsage,
  installLoginUsage,
  refreshLoginUsage,
} from "../support/helpers/usage-login";
import {
  installUsageReportsFixture,
  type UsageListRequest,
  type UsageReportsFixture,
} from "../support/helpers/usage-reports";
import {
  claudeAndCodexReports,
  closeUsage,
  closeUsageFromBackdrop,
  closeUsageOptions,
  dragSidebarOuterEdgeTo,
  dragUsageCardAbove,
  expectEveryPinnedValueShown,
  expectNoUsageItem,
  expectPinnedSources,
  expectPinnedUsage,
  expectPinnedValueCutOff,
  expectPinnedValueShown,
  expectSummaryInSidebar,
  expectUnpinnableRows,
  expectUsageCardNamed,
  expectUsageCardOrder,
  expectUsageEntryRow,
  expectUsageItemLoading,
  installTallUsageSource,
  liftPressOpensUsage,
  openCompactSidebar,
  openUsageFromEntryRow,
  openUsageFromIcon,
  openUsageFromItem,
  openUsageFromPhoneMore,
  openUsageOptions,
  openUsageSources,
  pickUsageHost,
  pinRow,
  pressUsageItem,
  refreshAllUsage,
  resizeSidebarTo,
  runningOn,
  scrollUsageToWindow,
  seedUsagePins,
  setSummaryInSidebar,
  setUsageCardOn,
  showUsageAs,
  togglePin,
  usageItem,
  usageModal,
  usageModalHost,
  usageReportsWithBalances,
} from "../support/helpers/usage-sidebar-item";
import { createTempGitRepo } from "../support/helpers/workspace";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";

const WIDE = { width: 1440, height: 900 };
const COMPACT = { width: 390, height: 844 };
const ICON = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="currentColor"/></svg>';

const emptyHome = path.join(tmpdir(), `paseo-usage-empty-${randomUUID()}`);
test.use({
  e2eDaemonEnvironment: {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    CODEX_HOME: emptyHome,
    CLAUDE_CONFIG_DIR: emptyHome,
    XDG_DATA_HOME: emptyHome,
    PI_CODING_AGENT_DIR: emptyHome,
    COPILOT_TOKEN: "",
    GITHUB_TOKEN: "",
    GITHUB_PAT: "",
    CURSOR_ACCESS_TOKEN: "",
    CURSOR_TOKEN: "",
    GROK_API_KEY: "",
    GROK_TOKEN: "",
    KIMI_TOKEN: "",
    KIMI_API_KEY: "",
    KIMI_CODE_HOME: emptyHome,
    MINIMAX_API_KEY: "",
    ZAI_API_KEY: "",
    GLM_API_KEY: "",
  },
});

function forcedRefreshes(usage: UsageReportsFixture): UsageListRequest[] {
  return usage.listRequests().filter((request) => request.forceRefresh);
}

async function expectForcedRefreshes(
  usage: UsageReportsFixture,
  expected: UsageListRequest[],
): Promise<void> {
  await expect.poll(() => forcedRefreshes(usage)).toEqual(expected);
}

async function expectForcedRefreshCount(
  usage: UsageReportsFixture,
  expected: number,
): Promise<void> {
  await expect.poll(() => forcedRefreshes(usage).length).toBe(expected);
}

async function removeStorageKey(page: Page, key: string): Promise<void> {
  await page.evaluate((storageKey) => localStorage.removeItem(storageKey), key);
}

async function emitConsoleError(page: Page, message: string): Promise<void> {
  await page.evaluate((text) => console.error(text), message);
}

// Two hours reads "2h ago" for an hour, so the assertion cannot race the clock.
function twoHoursAgo(): string {
  return new Date(Date.now() - 2 * 60 * 60_000).toISOString();
}

function weeklyReport(sourceId: string, usedPct: number): UsageReportEntry {
  return {
    id: `${sourceId}:a`,
    account: {},
    fetchedAt: twoHoursAgo(),
    sourceId,
    sourceLabel: `${sourceId} plan`,
    report: { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct }] },
  };
}

function accountReport(sourceId: string, account: string, usedPct: number): UsageReportEntry {
  return {
    ...weeklyReport(sourceId, usedPct),
    id: `${sourceId}:${account}`,
    account: { label: account },
  };
}

function report(input: {
  sourceId: string;
  sourceLabel: string;
  report:
    | Partial<Extract<UsageReportEntry["report"], { status: "available" }>>
    | Exclude<UsageReportEntry["report"], { status: "available" }>;
}): UsageReportEntry {
  return {
    id: `${input.sourceId}:account`,
    account: { label: input.sourceId === "alpha" ? "dev@example.com" : undefined },
    fetchedAt: "2026-01-01T00:00:00.000Z",
    sourceId: input.sourceId,
    sourceLabel: input.sourceLabel,
    icon: ICON,
    report:
      input.report.status === "error" ||
      input.report.status === "unavailable" ||
      input.report.status === "not_fetched"
        ? input.report
        : {
            status: "available",
            windows: [],
            ...input.report,
          },
  };
}

function heldReports(reports: UsageReportEntry[]) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { response: { stream: [held, ...reports] }, release: () => release() };
}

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
 * `page.clock.fastForward()` cannot time out a pending request and trigger a WebSocket reconnect.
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

test.describe("usage modal and settings", () => {
  test("opens on host reports, refreshes individual cards, and shows phone inline freshness", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const serverId = getServerId();
    const alpha = (usedPct: number, fetchedAt: string): UsageReportEntry => ({
      id: "alpha:a",
      account: {},
      fetchedAt,
      sourceId: "alpha",
      sourceLabel: "Alpha plan",
      report: {
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", usedPct }],
      },
    });
    const beta: UsageReportEntry = {
      id: "beta:b",
      account: {},
      fetchedAt: twoHoursAgo(),
      sourceId: "beta",
      sourceLabel: "Beta plan",
      report: {
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 12 }],
      },
    };
    const gamma: UsageReportEntry = {
      id: "gamma:c",
      account: {},
      fetchedAt: "2026-01-01T00:00:00.000Z",
      sourceId: "gamma",
      sourceLabel: "Gamma plan",
      report: {
        status: "unavailable",
        problem: { kind: "no_quota", detail: "No active coding plan" },
      },
    };

    const usage = await installUsageReportsFixture(page, {
      lists: [
        (request) =>
          request.forceRefresh
            ? [alpha(58, new Date().toISOString())]
            : [alpha(31, twoHoursAgo()), beta, gamma],
      ],
    });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);

    const group = page.getByTestId(`usage-host-${serverId}`);

    await test.step("one host omits the host subtitle and exposes tooltip freshness", async () => {
      await gotoAppShell(page);
      await openUsageFromItem(page);
      await usage.waitForListRequests(1);

      await expect(group.getByText("Alpha plan", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId("usage-modal-host")).toHaveCount(0);
      await expect(group.getByText("31% used")).toBeVisible();
      await expect(group.getByText("Beta plan", { exact: true })).toBeVisible();
      await expect(group.getByText("12% used")).toBeVisible();
      await expect(group.getByText("Gamma plan", { exact: true })).toBeVisible();
      await expect(group.getByText("Unavailable", { exact: true })).toBeVisible();

      await group.getByTestId("usage-refresh").first().hover();
      await expect(page.getByTestId("usage-freshness-tooltip")).toHaveText("Updated 2h ago");
      await expect(group.getByTestId("usage-freshness")).toHaveCount(0);
    });

    await test.step("refreshing one card forces only that report and updates its freshness", async () => {
      const alphaRefresh = group.getByTestId("usage-refresh").first();
      await alphaRefresh.click();
      await expectForcedRefreshes(usage, [{ forceRefresh: true, reportIds: ["alpha:a"] }]);
      await expect(group.getByText("58% used")).toBeVisible();
      await expect(group.getByText("12% used")).toBeVisible();

      await group.getByTestId("usage-refresh").nth(1).hover();
      await expect(page.getByTestId("usage-freshness-tooltip")).toHaveText("Updated 2h ago");
      await alphaRefresh.hover();
      await expect(page.getByTestId("usage-freshness-tooltip")).toHaveText("Updated just now");
      await closeUsage(page);
    });

    await test.step("on a phone, cold load shows inline freshness inside the card", async () => {
      await page.setViewportSize(COMPACT);
      await gotoAppShell(page);
      await openCompactSidebar(page);
      await openUsageFromItem(page);
      await expect(group.getByText("Alpha plan", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(group.getByTestId("usage-freshness").first()).toHaveText("Updated 2h ago");
    });
  });

  test("keeps sidebar and modal provider order across a reversed refresh on desktop and compact", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const initial = [weeklyReport("opencode", 31), weeklyReport("openai", 12)];
    const refreshed = [weeklyReport("openai", 22), weeklyReport("opencode", 41)];
    const usage = await installUsageReportsFixture(page, {
      lists: [(request) => (request.forceRefresh ? refreshed : initial)],
    });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const group = page.getByTestId(`usage-host-${getServerId()}`);

    const verifyAtWidth = async (width: number) => {
      const compact = width === COMPACT.width;
      await page.setViewportSize({ width, height: 900 });
      await gotoAppShell(page);
      if (compact) await openCompactSidebar(page);
      await expectPinnedUsage(page, ["12% Weekly", "31% Weekly"]);
      await openUsageFromItem(page);

      await expect(group.getByText(/^(opencode|openai) plan$/)).toHaveText([
        "openai plan",
        "opencode plan",
      ]);
      if (!compact) await expectPinnedUsage(page, ["12% Weekly", "31% Weekly"]);

      const requestCount = usage.listRequests().length;
      await refreshAllUsage(page);
      await usage.waitForListRequests(requestCount + 1);
      await expect(group.getByText("41% used", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Refresh all", exact: true })).toBeEnabled();
      await expect(group.getByText(/^(opencode|openai) plan$/)).toHaveText([
        "openai plan",
        "opencode plan",
      ]);
      if (compact) {
        await closeUsage(page);
      }
      await expectPinnedUsage(page, ["22% Weekly", "41% Weekly"]);
    };

    await test.step("desktop preserves alphabetical order", () => verifyAtWidth(WIDE.width));
    await test.step("compact preserves alphabetical order", () => verifyAtWidth(COMPACT.width));
  });

  test("tells two logins of one source apart until they share a subscription", async ({ page }) => {
    test.setTimeout(120_000);
    const [claude, codex] = claudeAndCodexReports();
    const personal = { ...claude, id: "claude:personal" };
    const work = { ...claude, id: "claude:work", account: { label: "work@example.com" } };
    const separate = [
      runningOn(personal, "Claude"),
      runningOn(work, "Claude (Work)"),
      runningOn(codex, "Codex"),
    ];
    const shared = [runningOn(personal, "Claude", "Claude (Work)"), runningOn(codex, "Codex")];
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    await installUsageReportsFixture(page, {
      lists: [(request) => (request.forceRefresh ? shared : separate)],
    });
    await gotoAppShell(page);

    await test.step("two accounts are two cards, and the second sidebar icon is marked", async () => {
      await expectPinnedSources(page, { count: 3, tags: ["Work"] });
      await openUsageFromItem(page);
      await expectUsageCardNamed(page, "claude:personal", "Claude");
      await expectUsageCardNamed(page, "claude:work", "Claude (Work)");
      await expectUsageCardNamed(page, "codex:default", "Codex");
    });

    await test.step("the Sources list names them the same way", async () => {
      await openUsageSources(page);
      await expect(page.getByTestId("usage-source-toggle-claude:work")).toContainText(
        "Claude (Work)",
      );
      await closeUsageOptions(page);
    });

    await test.step("one shared subscription is one card naming both, with nothing to mark", async () => {
      await refreshAllUsage(page);
      await expectUsageCardOrder(page, ["claude:personal", "codex:default"]);
      await expectUsageCardNamed(page, "claude:personal", "Claude · Claude (Work)");
      await expectUsageCardNamed(page, "codex:default", "Codex");
      await closeUsage(page);
      await expectPinnedSources(page, { count: 2, tags: [] });
    });
  });

  test("keeps a card turned off and a dragged order after a reload", async ({ page }) => {
    test.setTimeout(120_000);
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    await installUsageReportsFixture(page, {
      lists: [
        [
          accountReport("beta", "work", 12),
          weeklyReport("alpha", 31),
          accountReport("beta", "home", 20),
        ],
      ],
    });
    await gotoAppShell(page);
    // Three labels beside the two marks on beta's accounts overflow the summary: values alone.
    await expectPinnedSources(page, { count: 3, tags: ["home", "work"] });
    await expectPinnedUsage(page, ["31%", "20%", "12%"]);
    await openUsageFromItem(page);
    await expectUsageCardOrder(page, ["alpha:a", "beta:home", "beta:work"]);

    const alphaHandle = page
      .getByTestId("usage-report-alpha:a")
      .getByRole("button", { name: "Reorder alpha plan", exact: true });
    await alphaHandle.focus();
    await expect(alphaHandle).toBeFocused();
    await alphaHandle.blur();

    // Turning a source off in the dedicated Sources list removes its card and sidebar summary.
    await setUsageCardOn(page, "beta:work", false);
    await expectUsageCardOrder(page, ["alpha:a", "beta:home"]);
    await expect(page.getByTestId("usage-report-beta:work")).toHaveCount(0);
    await expectPinnedUsage(page, ["31% Weekly", "20% Weekly"]);

    await dragUsageCardAbove(page, "beta:home", "alpha:a");
    await expectUsageCardOrder(page, ["beta:home", "alpha:a"]);
    await expectPinnedUsage(page, ["20% Weekly", "31% Weekly"]);

    await page.reload();
    await expectPinnedUsage(page, ["20% Weekly", "31% Weekly"]);
    await openUsageFromItem(page);
    await expectUsageCardOrder(page, ["beta:home", "alpha:a"]);
    await expect(page.getByTestId("usage-report-beta:work")).toHaveCount(0);
  });

  for (const [size, viewport] of Object.entries({ desktop: WIDE, compact: COMPACT })) {
    test(`dedicated Sources list manages default-off sources without clutter (${size})`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
      const [claude, codex] = claudeAndCodexReports();
      const fetchedAt = twoHoursAgo();
      await installUsageReportsFixture(page, {
        lists: [
          () => [
            claude!,
            codex!,
            {
              id: "copilot:default",
              account: {},
              fetchedAt,
              sourceId: "copilot",
              sourceLabel: "GitHub Copilot",
              defaultEnabled: false,
              report: {
                status: "unavailable",
                problem: { kind: "rejected", status: 403 },
              },
            },
            {
              id: "cursor:default",
              account: { label: "dev@example.com" },
              fetchedAt,
              sourceId: "cursor",
              sourceLabel: "Cursor",
              defaultEnabled: false,
              report: {
                status: "available",
                windows: [
                  { id: "monthly", label: "Monthly", shortLabel: "mo", summary: true, usedPct: 18 },
                ],
              },
            },
          ],
        ],
      });
      await page.setViewportSize(viewport);
      await gotoAppShell(page);
      if (size === "compact") {
        await openCompactSidebar(page);
      }
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await openUsageFromItem(page);
      await expectUsageCardOrder(page, ["claude:default", "codex:default"]);
      await expect(page.getByTestId("usage-report-copilot:default")).toHaveCount(0);
      await expect(page.getByTestId("usage-report-cursor:default")).toHaveCount(0);

      await openUsageOptions(page);
      await expect(page.getByTestId("usage-options-sources")).toContainText("2 of 4");

      if (size === "compact") {
        await page.getByTestId("usage-options-sources").focus();
        await expect(page.getByTestId("usage-options-sources")).toBeFocused();
        await expect(page.getByTestId("usage-options-sources")).toHaveAttribute("tabindex", "0");
        await page.keyboard.press("Enter");
      } else {
        await page.getByTestId("usage-options-sources").click();
      }
      await expect(
        page.locator('[data-testid^="usage-source-toggle-"]:visible').first(),
      ).toBeVisible();
      const claudeToggle = page.getByRole("checkbox", { name: /^Claude/ });
      const copilotToggle = page.getByRole("checkbox", { name: /^GitHub Copilot/ });
      const cursorToggle = page.getByRole("checkbox", { name: /^Cursor/ });
      await expect(claudeToggle).toBeChecked();
      await expect(copilotToggle).not.toBeChecked();
      await expect(copilotToggle).toContainText("Provider inactive");

      if (size === "compact") {
        await cursorToggle.focus();
        await expect(cursorToggle).toBeFocused();
        await expect(cursorToggle).toHaveAttribute("tabindex", "0");
        await page.keyboard.press("Space");
      } else {
        await cursorToggle.click();
      }
      await expect(cursorToggle).toBeChecked();
      await closeUsageOptions(page);
      await expectUsageCardOrder(page, ["claude:default", "codex:default", "cursor:default"]);

      await openUsageSources(page);
      await page.getByTestId("usage-source-toggle-claude:default").click();
      await page.getByTestId("usage-source-toggle-codex:default").click();
      await page.getByTestId("usage-source-toggle-cursor:default").click();
      await closeUsageOptions(page);
      await expect(page.getByTestId("usage-all-hidden")).toBeVisible();
      await expect(page.getByTestId("usage-choose-sources")).toBeVisible();
      await page.getByTestId("usage-choose-sources").click();
      await expect(page.getByTestId("usage-options-sources")).toContainText("0 of 4");
    });
  }

  test("Usage Settings menu switches used/remaining and refreshes all across desktop and compact", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const usage = await installUsageReportsFixture(page, {
      lists: [() => claudeAndCodexReports()],
    });
    const screen = page.getByTestId(`usage-host-${getServerId()}`);

    const verifyMenu = async (viewport: { width: number; height: number }, compact: boolean) => {
      await page.setViewportSize(viewport);
      await gotoAppShell(page);
      if (compact) await openCompactSidebar(page);
      await openUsageFromItem(page);
      await expect(screen.getByText("Claude", { exact: true })).toBeVisible({ timeout: 30_000 });
      const settings = page.getByTestId("usage-options-menu");
      await expect(settings).toHaveAccessibleName("Settings");
      await expect(page.getByTestId("usage-display-used")).toHaveCount(0);

      await openUsageOptions(page);
      await expect(page.getByText("Pinned windows show in the sidebar footer")).toBeVisible();
      await expect(page.getByTestId("usage-display-used")).toHaveAttribute("aria-selected", "true");
      await closeUsageOptions(page);

      await showUsageAs(page, "remaining");
      await expect(screen.getByText("69% left")).toBeVisible();
      await showUsageAs(page, "used");
      await expect(pinRow(screen, "Claude", "Session")).toHaveAccessibleName(
        /^Pin Claude Session, 31% used · resets /,
      );

      const beforeForced = forcedRefreshes(usage).length;
      await refreshAllUsage(page);
      await expect.poll(() => forcedRefreshes(usage).length).toBe(beforeForced + 1);
      expect(forcedRefreshes(usage).at(-1)).toEqual({ forceRefresh: true });
    };

    await test.step("desktop", () => verifyMenu(WIDE, false));
    await test.step("compact", () => verifyMenu(COMPACT, true));
  });

  test("usage settings renders all report shapes, keeps manual reports un-fetched, syncs display mode, and forces refresh", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const serverId = getServerId();
    const usage = await installUsageReportsFixture(page, {
      lists: [
        (request) => {
          const manualFetched =
            request.forceRefresh && request.reportIds?.includes("quota:account");
          const forcedAll = request.forceRefresh && !request.reportIds;
          return [
            report({
              sourceId: "alpha",
              sourceLabel: "Alpha plan",
              report: {
                planLabel: "Max",
                windows: [{ id: "session", label: "Session", usedPct: forcedAll ? 64 : 7 }],
              },
            }),
            report({
              sourceId: "beta",
              sourceLabel: "Beta plan",
              report: {
                planLabel: "Coding plan",
                windows: [
                  { id: "biweekly", label: "Biweekly", usedPct: 23 },
                  { id: "daily", label: "Daily", remainingPct: 30 },
                ],
                balances: [
                  { id: "credits", label: "Credits", remaining: 1234, unit: "credits" },
                  { id: "extra", label: "Extra usage", used: 5, limit: 20, unit: "usd" },
                ],
                details: [{ id: "valid", label: "Valid until", value: "2026-12-31" }],
              },
            }),
            report({
              sourceId: "gamma",
              sourceLabel: "Gamma plan",
              report: { status: "error", error: "Gamma auth expired" },
            }),
            {
              ...report({
                sourceId: "quota",
                sourceLabel: "Quota",
                report: manualFetched
                  ? { status: "available", windows: [{ id: "w", label: "Weekly", usedPct: 12 }] }
                  : { status: "not_fetched" },
              }),
              refresh: "manual",
            },
          ];
        },
      ],
    });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);

    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHostSection(page, serverId, "usage");
    await usage.waitForListRequests(1);

    const card = page.getByTestId("usage-card");

    await test.step("renders available, balance, detail, error, and manual not_fetched reports", async () => {
      await expect(card.getByText("Alpha plan", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(card.getByText("dev@example.com", { exact: true })).toBeVisible();
      await expect(card.getByText("Beta plan", { exact: true })).toBeVisible();
      await expect(card.getByText("70% used")).toBeVisible();
      await expect(card.getByText("1,234 left", { exact: true })).toBeVisible();
      await expect(card.getByText("$5.00 / $20.00", { exact: true })).toBeVisible();
      await expect(card.getByText("2026-12-31", { exact: true })).toBeVisible();
      await expect(card.getByText("Gamma auth expired", { exact: true })).toBeVisible();

      const quotaCard = page.getByTestId("usage-report-quota:account");
      await expect(
        quotaCard.getByText("Not checked yet. Quota usage updates only when you refresh it."),
      ).toBeVisible();
      await expect(quotaCard.getByText("Error", { exact: true })).toHaveCount(0);
      expect(forcedRefreshes(usage)).toHaveLength(0);
    });

    await test.step("manual report refreshes only on its own Refresh button", async () => {
      const quotaCard = page.getByTestId("usage-report-quota:account");
      await quotaCard.getByTestId("usage-refresh").click();
      await expect(quotaCard.getByText("12% used")).toBeVisible();
      expect(forcedRefreshes(usage)).toEqual([
        { forceRefresh: true, reportIds: ["quota:account"] },
      ]);
    });

    await test.step("shared percentage display mode applies to the host section", async () => {
      await expect(page.getByTestId("usage-options-menu")).toBeVisible();
      const hostUsageUrl = page.url();
      await gotoAppShell(page);
      await openUsageFromItem(page);
      await showUsageAs(page, "remaining");
      await page.goto(hostUsageUrl);
      await expect(card.getByText("30% left")).toBeVisible();
      await expect(card.getByText("93% left")).toBeVisible();
      await showUsageAs(page, "used");
    });

    await test.step("Refresh all forces a fresh report", async () => {
      await expect(card.getByText("7% used")).toBeVisible({ timeout: 10_000 });
      await refreshAllUsage(page);
      await expectForcedRefreshCount(usage, 2);
      await expect(card.getByText("64% used")).toBeVisible();
    });
  });

  test("unsupported hosts prompt to update in modal and host settings without calling usage", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const serverId = getServerId();
    const usage = await installUsageReportsFixture(page, { usageSupported: false });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);

    await gotoAppShell(page);
    await openUsageFromItem(page);
    await expect(
      page.getByTestId(`usage-host-${serverId}`).getByText(/^Update .+ to see usage$/),
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("usage-options-menu")).toHaveCount(0);
    await expect(page.getByTestId("usage-refresh-all")).toHaveCount(0);
    await closeUsage(page);

    await openSettings(page);
    await openSettingsHostSection(page, serverId, "usage");
    await expect(
      // Names the host: "Update Laptop to see usage".
      page.getByTestId("usage-card").getByText(/^Update (?!the host ).+ to see usage$/),
    ).toBeVisible({ timeout: 10_000 });
    expect(usage.listRequests()).toHaveLength(0);
  });

  test("Check usage applies to the host and Turn on restores cards", async ({
    page,
    e2eWorkerClient,
  }) => {
    test.setTimeout(180_000);
    const previous = (await e2eWorkerClient.getDaemonConfig()).config.usage ?? { enabled: true };
    try {
      const usage = await installUsageReportsFixture(page, {
        lists: [() => claudeAndCodexReports()],
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
      await gotoAppShell(page);
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await openUsageFromItem(page);
      await usage.waitForListRequests(1);
      await openUsageOptions(page);
      await page.getByRole("switch", { name: "Check usage", exact: true }).click();
      await closeUsageOptions(page);
      await expect(page.getByRole("button", { name: "Turn on", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Refresh all", exact: true })).toHaveCount(0);
      expect((await e2eWorkerClient.getDaemonConfig()).config.usage).toEqual({ enabled: false });
      await expectUsageEntryRow(page);
      const before = usage.listRequests().length;
      await closeUsage(page);
      await page.reload();
      await openUsageFromItem(page);
      await expect(page.getByRole("button", { name: "Turn on", exact: true })).toBeVisible();
      expect(usage.listRequests()).toHaveLength(before);
      await page.getByRole("button", { name: "Turn on", exact: true }).click();
      await expect(page.getByText("Claude", { exact: true })).toBeVisible();
      expect((await e2eWorkerClient.getDaemonConfig()).config.usage).toEqual({ enabled: true });
      // A separate client changes the policy, as another device would.
      await e2eWorkerClient.patchDaemonConfig({ usage: { enabled: false } });
      await expect(page.getByRole("button", { name: "Turn on", exact: true })).toBeVisible();
      await e2eWorkerClient.patchDaemonConfig({ usage: { enabled: true } });
      await expect(page.getByText("Claude", { exact: true })).toBeVisible();
    } finally {
      await e2eWorkerClient.patchDaemonConfig({ usage: previous });
    }
  });

  test("older hosts keep usage without a Check usage switch", async ({ page }) => {
    test.setTimeout(180_000);
    await installUsageReportsFixture(page, {
      usageSettingSupported: false,
      lists: [() => claudeAndCodexReports()],
    });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await gotoAppShell(page);
    await openUsageFromItem(page);
    await expect(page.getByText("Claude", { exact: true })).toBeVisible();
    await openUsageOptions(page);
    await expect(page.getByRole("switch", { name: "Check usage", exact: true })).toHaveCount(0);
  });

  test("a host picked in the Usage modal syncs with the sidebar across reload on desktop and phone", async ({
    page,
  }) => {
    test.setTimeout(420_000);
    const primaryServerId = getServerId();
    const longName = "build-box-eu-west-gpu-runner-02.internal";
    const secondary = await startIsolatedHostDaemon(
      `srv_usage_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    );
    try {
      await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
      await installUsageReportsFixture(page, { lists: [[weeklyReport("alpha", 31)]] });
      const secondaryReports = gate();
      await installUsageReportsFixture(page, {
        port: secondary.port,
        lists: [{ stream: [secondaryReports.promise, weeklyReport("beta", 12)] }],
      });

      await test.step("desktop modal host selection updates sidebar and persists across reload", async () => {
        await gotoAppShell(page);
        await addConnectedHostAndReload(page, {
          serverId: secondary.serverId,
          label: "Secondary box",
          port: secondary.port,
        });

        await expectPinnedUsage(page, ["31% Weekly"]);
        await openUsageFromItem(page);
        await expect(page.getByTestId(`usage-host-${primaryServerId}`)).toBeVisible();

        await expect(usageModalHost(page)).toHaveText("localhost");
        await pickUsageHost(page, secondary.serverId);
        const secondaryBody = page.getByTestId(`usage-host-${secondary.serverId}`);
        await expect(secondaryBody.getByText("Loading usage...")).toBeVisible();
        await expect(page.getByTestId("usage-modal-body").getByText("31% used")).toHaveCount(0);
        await expect(usageModalHost(page)).toHaveText("Secondary box");
        secondaryReports.open();
        await expect(secondaryBody.getByText("12% used")).toBeVisible({ timeout: 30_000 });
        await expectPinnedUsage(page, ["12% Weekly"]);

        await addConnectedHostAndReload(page, {
          serverId: secondary.serverId,
          label: "Secondary box",
          port: secondary.port,
        });
        await expectPinnedUsage(page, ["12% Weekly"]);
        await openUsageFromItem(page);
        await expect(
          page.getByTestId(`usage-host-${secondary.serverId}`).getByText("12% used"),
        ).toBeVisible({ timeout: 30_000 });
      });

      await test.step("phone host selection switches from the primary host and keeps Usage open", async () => {
        await removeStorageKey(page, "@paseo:app-settings");
        await page.setViewportSize({ width: 375, height: 812 });
        await gotoAppShell(page);
        await addConnectedHostAndReload(page, {
          serverId: secondary.serverId,
          label: longName,
          port: secondary.port,
        });
        await openCompactSidebar(page);
        await openUsageFromItem(page);
        await expect(usageModalHost(page)).toHaveText("localhost");
        await expect(
          page.getByTestId(`usage-host-${primaryServerId}`).getByText("31% used"),
        ).toBeVisible({ timeout: 30_000 });

        await pickUsageHost(page, secondary.serverId);

        await expect(
          page.getByTestId(`usage-host-${secondary.serverId}`).getByText("12% used"),
        ).toBeVisible({ timeout: 30_000 });
        await expect(usageModalHost(page)).toHaveText(longName);
        await expect(page.locator('[data-testid="usage-modal-title"]:visible')).toHaveText("Usage");
      });
    } finally {
      await secondary.close().catch(() => undefined);
    }
  });
});

const loginWindows: UsageReportEntry["report"] = {
  status: "available",
  windows: [
    { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 31 },
    { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 54 },
  ],
};

test.describe("login usage, clocks, and backoff", () => {
  test("expired login refreshes to windows with visible pin toggles on desktop and compact", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const fixture = await installLoginUsage({
      status: "unavailable",
      problem: {
        kind: "expired",
        expiresAt: new Date(Date.now() - 3_600_000).toISOString(),
        refreshedBy: "claude",
      },
    });
    try {
      await gotoAppShell(page);
      await openUsageFromItem(page);
      await expect(
        page.getByText("Claude: Login expired 1h ago. Run claude to refresh it.", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Unavailable", { exact: true })).toBeVisible();

      await fixture.setReport(loginWindows);
      await refreshLoginUsage(page);
      await expect(
        page.getByText("Claude: Login expired 1h ago. Run claude to refresh it.", { exact: true }),
      ).toHaveCount(0);
      await expectPinnedUsage(page, ["31% 5h", "54% wk"]);

      const card = page.getByTestId("usage-report-login-journey:account");
      const row = page.getByRole("checkbox", { name: /^Pin Claude Weekly, / });
      await expect(row).toBeChecked();
      await expect(row.getByTestId("usage-pin-glyph-pinned")).toBeVisible();
      await hoverUsageWindow(page, "Weekly");
      await expect(page.getByText("Unpin", { exact: true })).toBeVisible();

      await togglePin(card, "Claude", "Weekly");
      await expect(row.getByTestId("usage-pin-glyph-unpinned")).toBeVisible();
      await hoverUsageWindow(page, "Weekly");
      await expect(page.getByText("Pin", { exact: true })).toBeVisible();
      await expectPinnedUsage(page, ["31% 5h"]);

      await togglePin(card, "Claude", "Weekly");
      await expect(row.getByTestId("usage-pin-glyph-pinned")).toBeVisible();
      await expectPinnedUsage(page, ["31% 5h", "54% wk"]);

      await closeUsage(page);
      await page.setViewportSize(COMPACT);
      await openCompactSidebar(page);
      await openUsageFromItem(page);
      await expect(card.getByTestId("usage-pin-glyph-pinned")).toHaveCount(2);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const shape of ["seven-day-only", "Spark"] as const) {
    test(`Codex ${shape} windows use provider durations on the card and sidebar`, async ({
      page,
    }) => {
      await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
      const reset = Math.floor(Date.now() / 1000) + 5 * 86400;
      const source = await installCodexWindowUsage({
        rate_limit: {
          primary_window: { used_percent: 11, limit_window_seconds: 604800, reset_at: reset },
          secondary_window: null,
        },
        additional_rate_limits:
          shape === "Spark"
            ? [
                {
                  limit_name: "GPT-5.3-Codex-Spark",
                  metered_feature: "codex_bengalfox",
                  rate_limit: {
                    primary_window: {
                      used_percent: 0,
                      limit_window_seconds: 18000,
                      reset_at: Math.floor(Date.now() / 1000) + 3600,
                    },
                    secondary_window: {
                      used_percent: 0,
                      limit_window_seconds: 604800,
                      reset_at: reset,
                    },
                  },
                },
              ]
            : [],
      });
      try {
        await page.setViewportSize(WIDE);
        await gotoAppShell(page);
        await expect(usageItem(page)).toBeVisible();
        await openUsageFromItem(page);
        await expectCodexReportedWindows(page, shape);
      } finally {
        await source.cleanup();
      }
    });
  }

  test("all logins failing shows each harness and remedy, then only usage when one succeeds", async ({
    page,
  }) => {
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const fixture = await installLoginUsage([
      {
        harness: "Codex",
        report: { status: "error", error: "Usage API returned 500. Try again." },
      },
      {
        harness: "OpenCode",
        report: {
          status: "unavailable",
          problem: { kind: "rejected", status: 401, refreshedBy: "opencode" },
        },
      },
      {
        harness: "Pi",
        report: { status: "unavailable", problem: { kind: "no_quota", detail: "No active plan" } },
      },
      {
        harness: "OMP",
        report: {
          status: "unavailable",
          problem: { kind: "rejected", status: 403, refreshedBy: "omp" },
        },
      },
    ]);
    try {
      await gotoAppShell(page);
      await openUsageFromItem(page);
      await expectLoginErrors(page, [
        "Codex: Usage API returned 500. Try again.",
        "OpenCode: Login rejected (HTTP 401). Run opencode to refresh it.",
        "Pi: No active plan",
        "OMP: Login rejected (HTTP 403). Run omp to refresh it.",
      ]);
      await fixture.setReport([
        {
          harness: "Codex",
          report: { status: "error", error: "Usage API returned 500. Try again." },
        },
        {
          harness: "OpenCode",
          report: {
            status: "available",
            windows: [{ id: "weekly", label: "Weekly", usedPct: 42 }],
          },
        },
      ]);
      await refreshLoginUsage(page);
      await expectLoginUsageOnly(page, "42% used");
    } finally {
      await fixture.cleanup();
    }
  });

  for (const compact of [false, true]) {
    test(`failed polls retain usage and successful freshness (${compact ? "footer" : "tooltip"})`, async ({
      page,
    }) => {
      await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
      const fixture = await installLoginUsage({ status: "error", error: "Initial failure" });
      try {
        await page.clock.install();
        await page.setViewportSize(compact ? COMPACT : WIDE);
        await gotoAppShell(page);
        if (compact) {
          await openCompactSidebar(page);
        }
        await openUsageFromItem(page);
        await expectLoginErrors(page, ["Claude: Initial failure"]);
        await test.step("developer errors do not interrupt freshness inspection", async () => {
          await emitConsoleError(page, "E2E: developer toast while Usage is open");
          await expectLoginUsageFreshness(page, "No successful update", compact);
        });

        await fixture.setReport({
          status: "available",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 42, resetsAt: "2000-01-01T00:00:00Z" },
          ],
        });
        await page.clock.setFixedTime(new Date(Date.now() + 3_900_000));
        await refreshLoginUsage(page);
        await expectLoginUsageOnly(page, "42% used");
        await advanceUsageClock(page, 60_000);
        await expectLoginUsageFreshness(page, "Updated 1h ago", compact);

        await fixture.setReport({ status: "error", error: "Rate limited" });
        await refreshLoginUsage(page);
        await expectRetainedLoginUsage(page, "Claude: Rate limited");
        await expectLoginUsageFreshness(page, "Last updated 1h ago", compact);
        if (compact) {
          await closeUsage(page);
          await expectPinnedUsage(page, ["42% Weekly"]);
          await expect(usageItem(page).getByTestId("sidebar-usage-error")).toBeVisible();
          await expect(usageItem(page)).toHaveAccessibleName(/Unable to refresh usage/);
          await openUsageFromItem(page);
        } else {
          await expectPinnedUsage(page, ["42% Weekly"]);
          await expect(usageItem(page).getByTestId("sidebar-usage-error")).toBeVisible();
          await expect(usageItem(page)).toHaveAccessibleName(/Unable to refresh usage/);
          await closeUsage(page);
          await openUsageFromItem(page);
        }
        await expectRetainedLoginUsage(page, "Claude: Rate limited");

        await refreshLoginUsage(page);
        await expectRetainedLoginUsage(page, "Claude: Rate limited");
        await expectLoginUsageFreshness(page, "Last updated 1h ago", compact);

        await fixture.setReport({
          status: "unavailable",
          problem: { kind: "no_quota", detail: "No active quota" },
        });
        await refreshLoginUsage(page);
        await expectRetainedLoginUsage(page, "Claude: No active quota");
        await expectLoginUsageFreshness(page, "Last updated 1h ago", compact);
        if (!compact) {
          await expectPinnedUsage(page, ["42% Weekly"]);
          await expect(usageItem(page).getByTestId("sidebar-usage-error")).toHaveCount(0);
        }

        await fixture.setReport({
          status: "available",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 43 }],
        });
        await page.clock.setFixedTime(new Date(Date.now() + 150_000));
        await refreshLoginUsage(page);
        await expectLoginUsageOnly(page, "43% used");
        if (!compact) {
          await expectPinnedUsage(page, ["43% Weekly"]);
          await expect(usageItem(page).getByTestId("sidebar-usage-error")).toHaveCount(0);
          await expect(usageItem(page)).not.toHaveAccessibleName(/Unable to refresh usage/);
        }
        await advanceUsageClock(page, 60_000);
        await expect(page.getByText("42% used", { exact: true })).toHaveCount(0);
        await expectLoginUsageFreshness(page, "Updated 2m ago", compact);
        if (compact) {
          await closeUsage(page);
          await expectPinnedUsage(page, ["43% Weekly"]);
          await expect(usageItem(page).getByTestId("sidebar-usage-error")).toHaveCount(0);
          await expect(usageItem(page)).not.toHaveAccessibleName(/Unable to refresh usage/);
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }

  test("usage percentages state their meaning and follow the selected language", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const login = await installLoginUsage({
      status: "available",
      windows: [{ id: "session", label: "Session", usedPct: 70, summary: true }],
    });
    try {
      await gotoAppShell(page);
      await openUsageFromItem(page);
      await expect(page.getByText("70% used", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await openSettings(page);
      await openSettingsSection(page, "general");
      await page.getByRole("button", { name: "System", exact: true }).click();
      await page.getByRole("menuitem", { name: "日本語 - Japanese", exact: true }).click();
      await page.getByRole("button", { name: "戻る", exact: true }).click();

      await expect(usageItem(page)).toHaveAccessibleName(
        /^使用状況: Claude セッション 70% 使用済み/,
      );
      await openUsageFromItem(page);
      await expect(page.getByText("70% 使用済み", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "すべて更新", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "設定", exact: true }).last().click();
      await expect(page.getByText("割合", { exact: true })).toBeVisible();
      await expect(page.getByText("使用済み", { exact: true })).toBeVisible();
      await expect(page.getByText("残り", { exact: true })).toBeVisible();
    } finally {
      await login.cleanup();
    }
  });

  test("open usage clocks advance without refreshing or reopening", async ({ page }) => {
    test.setTimeout(120_000);
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const now = new Date();
    const reset = new Date(now.getTime() + 30.5 * 60_000).toISOString();
    const login = await installLoginUsage({
      status: "available",
      windows: [
        { id: "session", label: "Session", usedPct: 42, resetsAt: reset },
        { id: "weekly", label: "Weekly", usedPct: 80, runsOutAt: reset, shortfallPct: 10 },
      ],
      balances: [{ id: "credits", label: "Credits", unit: "usd", remaining: 12, resetsAt: reset }],
    });
    try {
      await openCompactUsageWithClock(page, now);
      const card = page.getByTestId("usage-report-login-journey:account");
      await expect(card.getByTestId("usage-freshness")).toHaveText("Updated just now");
      await expect(card.getByText("resets in 30m", { exact: false }).first()).toBeVisible();
      const forecast = card.getByText(EXHAUSTION_CLOCK);
      await expect(forecast).toBeVisible();
      const forecastTime = (await forecast.innerText()).replace(/^[^0-9]+/, "");
      await advanceUsageClock(page, 120_000);
      await expect(card.getByTestId("usage-freshness")).toHaveText(/^Updated [12]m ago$/);
      await expect(card.getByText(/resets in (28|29)m/).first()).toBeVisible();
      await expect(forecast).toHaveText(new RegExp(` ${forecastTime}$`));
      await expect(card.getByTestId("provider-usage-balance-credits-reset")).toHaveText(
        /^resets in (28|29)m\s·\s/,
      );
    } finally {
      await login.cleanup();
    }
  });

  test("Refresh all keeps quota visible after a timeout and shows only reset details when back on track", async ({
    page,
  }) => {
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const reading = new Date();
    const login = await installLoginUsage(usageReading(reading, 40));
    try {
      const transport = await installDaemonWebSocketGate(page);
      await openCompactUsageWithClock(page, reading);
      await expectQuota(page, "40% used", EXHAUSTION_CLOCK);

      await timeOutUsageRefresh(page, transport);
      await expectQuota(page, "40% used", null);
      await expectUsageRefreshError(page).toBeVisible();

      await login.setReport(usageReading(reading, 10));
      transport.releaseHeldClientRequest();
      await refreshAllUsage(page);
      await expectQuota(page, "10% used", null);
      await expectUsageRefreshError(page).toBeHidden();
      await expect(page.getByRole("button", { name: "Refresh all", exact: true })).toBeEnabled({
        timeout: 30_000,
      });
    } finally {
      await login.cleanup();
    }
  });

  test("a card refresh timeout is visible alongside a newer quota forecast", async ({ page }) => {
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const reading = new Date();
    const login = await installLoginUsage(usageReading(reading, 40));
    try {
      const transport = await installDaemonWebSocketGate(page);
      await openCompactUsageWithClock(page, reading);
      await expectQuota(page, "40% used", EXHAUSTION_CLOCK);

      await delayCardRefreshResponse(page, transport);
      await login.setReport(usageReading(reading, 45));
      await refreshAllUsage(page);
      await expectQuota(page, "45% used", EXHAUSTION_CLOCK);

      await advanceUsageClock(page, 61_000);
      await expect(
        usageModal(page)
          .getByTestId("usage-report-login-journey:account")
          .getByTestId("usage-refresh-error"),
      ).toHaveText("Unable to refresh usage");
      await expectQuota(page, "45% used", EXHAUSTION_CLOCK);
    } finally {
      await login.cleanup();
    }
  });

  test("transient rate-limit backoff stays calm until explicitly refreshed, and sustained backoff shows Error", async ({
    page,
  }) => {
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    const now = Date.now();
    const twelveMinutesAgo = new Date(now - 12 * 60_000).toISOString();
    const tenMinutesFromNow = new Date(now + 10 * 60_000 + 30_000).toISOString();
    const fiveDaysFromNow = new Date(now + 5 * 24 * 60 * 60_000).toISOString();
    const [claudeTemplate] = claudeAndCodexReports();

    const availableSnapshot: Extract<UsageReport, { status: "available" }> = {
      status: "available",
      planLabel: "Max 20x",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: 34,
          remainingPct: 66,
          durationSeconds: 7 * 86_400,
          resetsAt: fiveDaysFromNow,
          tone: "ok",
        },
        {
          id: "weekly_model_fable",
          label: "Weekly · Fable",
          shortLabel: "wk Fable",
          usedPct: 29,
          remainingPct: 71,
          durationSeconds: 7 * 86_400,
          resetsAt: fiveDaysFromNow,
          tone: "ok",
        },
      ],
      details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
    };

    let mode: "deferred" | "sustained" = "deferred";
    const makeEntry = (fetchedAt: string): UsageReportEntry =>
      mode === "deferred"
        ? {
            id: "claude:default",
            account: { label: "dev@example.com" },
            fetchedAt,
            successfulAt: twelveMinutesAgo,
            sourceId: "claude",
            sourceLabel: "Claude",
            icon: claudeTemplate!.icon,
            refreshDeferred: {
              reason: "Rate limited by Claude.",
              retryAt: tenMinutesFromNow,
            },
            report: availableSnapshot,
          }
        : {
            id: "claude:default",
            account: { label: "dev@example.com" },
            fetchedAt,
            sourceId: "claude",
            sourceLabel: "Claude",
            icon: claudeTemplate!.icon,
            report: {
              status: "error",
              error: "Rate limited by Claude.",
              retryAt: tenMinutesFromNow,
            },
            lastSuccessful: {
              fetchedAt: twelveMinutesAgo,
              report: availableSnapshot,
            },
            loginErrors: [
              {
                harness: "Claude",
                report: {
                  status: "error",
                  error: "Rate limited by Claude.",
                  retryAt: tenMinutesFromNow,
                },
              },
            ],
          };

    let seq = 0;
    await installUsageReportsFixture(page, {
      lists: [
        () => {
          seq += 1;
          return [makeEntry(new Date(now + seq * 1_000).toISOString())];
        },
      ],
    });

    await gotoAppShell(page);
    await expectPinnedUsage(page, ["34% wk"]);
    await expect(usageItem(page).getByTestId("sidebar-usage-error")).toHaveCount(0);

    await openUsageFromItem(page);
    const card = usageModal(page).getByTestId("usage-report-claude:default");
    await expect(card).toBeVisible();
    await expect(card.getByText("Error", { exact: true })).toHaveCount(0);
    await expect(card.getByTestId("usage-login-error")).toHaveCount(0);
    await expect(card.getByTestId("usage-notice")).toHaveCount(0);

    const refreshButton = card.getByRole("button", { name: "Refresh Claude", exact: true });
    await refreshButton.hover();
    await expect(page.getByTestId("usage-freshness-tooltip")).toHaveText(
      /^Updated 1[23]m ago · Retrying in (9|10)m$/,
    );

    await refreshButton.click();
    await expect(card.getByTestId("usage-notice")).toHaveText(
      /^Rate limited · retrying in (9|10)m$/,
    );
    await expect(card.getByText("Error", { exact: true })).toHaveCount(0);
    await expect(card.getByTestId("usage-login-error")).toHaveCount(0);

    mode = "sustained";
    await refreshButton.click();
    await expect(card.getByText("Error", { exact: true })).toBeVisible();
    await expect(card.getByTestId("usage-login-error")).toHaveText(
      /^Claude: Rate limited by Claude\. Retrying in (9|10)m$/,
    );
    await expect(card.getByTestId("usage-notice")).toHaveCount(0);
    await closeUsage(page);
    await expect(usageItem(page).getByTestId("sidebar-usage-error")).toBeVisible();
  });
});

test.describe("sidebar usage item and polling", () => {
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
    const requestsBeforeRefresh = usage.listRequests();

    usedPct = 42;
    await fastForwardUsageClock(page, usage, 5 * 60_000);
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

  for (const [size, viewport] of Object.entries({ desktop: WIDE, compact: COMPACT })) {
    test(`long usage reports scroll between their first and last windows on ${size}`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const source = await installTallUsageSource();
      try {
        await page.setViewportSize(viewport);
        await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
        await gotoAppShell(page);
        if (size === "compact") await openCompactSidebar(page);
        await expect(usageItem(page)).toBeInViewport();
        await openUsageFromItem(page);
        const content = usageModal(page);
        await expect(content.getByText("Window 20", { exact: true })).toHaveCount(1);
        await waitForSettledPosition(content);
        await expect(content.getByText("Window 20", { exact: true })).not.toBeInViewport();
        await scrollUsageToWindow(page, "Window 20");
        await expect(content.getByText("Window 20", { exact: true })).toBeInViewport();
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
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await openSidebarNavSettings(page);
      await expectFooterItemSetting(page, "usage", true);
      await page.setViewportSize(COMPACT);
      await expect(page.getByTestId("sidebar-nav-section-listTop")).toHaveCount(0);
      await gotoAppShell(page);
      await openCompactSidebar(page);
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await page.setViewportSize(WIDE);
      await gotoAppShell(page);
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await openUsageFromItem(page);
      await expect(pinRow(screen, "Claude", "Session")).toBeChecked();
      await expect(pinRow(screen, "Claude", "Weekly")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Session")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Weekly")).toBeChecked();
    });

    await test.step("pinning Claude 5-hour and Codex weekly shows both in the Usage item", async () => {
      await expect(screen.getByText("Claude", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId("usage-modal-host")).toHaveCount(0);
      await openUsageOptions(page);
      await expect(page.getByTestId("usage-options-host")).toHaveCount(0);
      await closeUsageOptions(page);
      await togglePin(screen, "Claude", "Weekly");
      await expectPinnedUsage(page, ["31% 5h", "7% 5h", "12% wk"]);
      await expect(pinRow(screen, "Claude", "Session")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Session")).toBeChecked();
      await expect(pinRow(screen, "Codex", "Weekly")).toBeChecked();
      await togglePin(screen, "Codex", "Session");
      await expectPinnedUsage(page, ["31% 5h", "12% wk"]);
      await expect(usageItem(page)).not.toHaveText("Usage");
      await expect(page.getByRole("button", { name: "Refresh all", exact: true })).toBeVisible();
    });

    await test.step("Summary in sidebar switch hides item and pins, then restores saved pins across reload", async () => {
      const claude = screen.getByTestId("usage-report-claude:default");
      await setSummaryInSidebar(page, false);
      await expectNoUsageItem(page);
      await expect(claude.getByText("Session", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expectUnpinnableRows(claude);
      await expectUnpinnableRows(screen.getByTestId("usage-report-codex:default"));
      await expectSummaryInSidebar(page, false);

      await page.reload();
      await openUsageFromIcon(page);
      await expectSummaryInSidebar(page, false);
      await expect(claude.getByText("Session", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expectUnpinnableRows(claude);

      await setSummaryInSidebar(page, true);
      await expectPinnedUsage(page, ["31% 5h", "12% wk"]);
      await expect(pinRow(screen, "Claude", "Session")).toBeChecked();
      await expect(pinRow(screen, "Claude", "Weekly")).not.toBeChecked();
      await expect(pinRow(screen, "Codex", "Session")).not.toBeChecked();
      await expect(pinRow(screen, "Codex", "Weekly")).toBeChecked();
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
      await openUsageFromItem(page);
      const sheet = usageModal(page);
      await expect(sheet.getByText("Codex", { exact: true })).toBeInViewport();
      await expect(sheet.getByText("88% left")).toBeVisible();
      await expect(pinRow(sheet, "Claude", "Session")).toBeChecked();
      await expect(pinRow(sheet, "Claude", "Weekly")).not.toBeChecked();
      await expect(pinRow(sheet, "Claude", "Session")).toHaveAccessibleName(
        /^Pin Claude Session, \d+% left( · .+)?$/,
      );
      await expect(page.locator('[data-testid="usage-options-menu"]:visible')).toBeVisible();
      await expect(page.locator('[data-testid="usage-refresh-all"]:visible')).toBeVisible();
      await openUsageOptions(page);
      await expect(page.getByTestId("usage-display-remaining")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await closeUsageOptions(page);
      await expect(sheet.getByTestId("usage-display-used")).toHaveCount(0);
      await expect(sheet).toBeVisible();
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
      await closeUsage(page);
    });

    await test.step("Settings > Sidebar lists the Usage item", async () => {
      await openSidebarNavSettings(page);
      const footer = page.getByTestId("sidebar-nav-section-footer");
      await expect(
        footer.getByTestId("sidebar-nav-item-usage").getByText("Usage", { exact: true }),
      ).toBeVisible();
      await leaveSettings(page);
    });
  });

  test("Usage item shows loading placeholder while reports stream and opens Usage on desktop, phone, and empty data", async ({
    page,
  }) => {
    const reports = heldReports(claudeAndCodexReports());
    const phoneReports = heldReports(claudeAndCodexReports());
    const unavailableReports = heldReports([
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
    let currentResponse = reports.response;
    await installUsageReportsFixture(page, {
      lists: [() => currentResponse],
    });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);

    await test.step("on desktop, pressing the placeholder and releasing after load opens Usage", async () => {
      await page.setViewportSize(WIDE);
      await gotoAppShell(page);
      await expectUsageItemLoading(page);
      await pressUsageItem(page);
      reports.release();
      await expectPinnedUsage(page, ["31% 5h", "54% wk", "7% 5h", "12% wk"]);
      await liftPressOpensUsage(page);
      await closeUsage(page);
    });

    await test.step("on a phone, loading strip transitions to summary and opens Usage sheet", async () => {
      currentResponse = phoneReports.response;
      await page.setViewportSize(COMPACT);
      await gotoAppShell(page);
      await openCompactSidebar(page);
      await expectUsageItemLoading(page);

      phoneReports.release();
      await expectPinnedUsage(page, [/^31%/, /^54%/, /^7%/, /^12%/]);
      await expect(usageItem(page)).not.toHaveAttribute("aria-busy", "true");
      await expect(usageItem(page).getByTestId("sidebar-usage-skeleton")).toHaveCount(0);

      await usageItem(page).click();
      await expect(usageModal(page)).toBeVisible();
    });

    await test.step("without summary data the Usage item becomes a plain Usage row that opens Usage", async () => {
      currentResponse = unavailableReports.response;
      await page.setViewportSize(WIDE);
      await gotoAppShell(page);
      await expectUsageItemLoading(page);
      await pressUsageItem(page);
      unavailableReports.release();
      await expectUsageEntryRow(page);
      await liftPressOpensUsage(page);
      await closeUsage(page);
      await expectFooterSeparator(page, true);
      await openUsageFromEntryRow(page);
    });
  });

  test("a summary that wrapped onto two lines waits for all parts while reloading, then falls back to the Usage row", async ({
    page,
  }) => {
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

    await page.reload();
    await expectUsageItemLoading(page);
    await openUsageFromItem(page);
    reports.releaseFirst();
    await expect(usageModal(page).getByTestId("usage-report-claude:default")).toBeVisible();
    await expectUsageItemLoading(page);
    reports.releaseRest();
    await expectPinnedUsage(page, twoLines);
    await closeUsage(page);

    await test.step("once nothing pinned has data, the next load reserves the Usage row", async () => {
      await page.reload();
      await expectUsageEntryRow(page);
      await page.reload();
      await expectUsageItemLoading(page);
      noData.release();
      await expectUsageEntryRow(page);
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
    const claudePath = /<path[^>]* d="([^"]+)"/.exec(claudeAndCodexReports()[0]!.icon!)![1]!;
    const codexPath = /<path[^>]* d="([^"]+)"/.exec(claudeAndCodexReports()[1]!.icon!)![1]!;
    const summary = usageItem(page).getByTestId("sidebar-usage-source");
    await expect(summary.nth(0).locator("svg path").first()).toHaveAttribute("d", claudePath);
    await expect(summary.nth(1).locator("svg path").first()).toHaveAttribute("d", codexPath);
    await openUsageFromItem(page);
    const screen = page.getByTestId(`usage-host-${getServerId()}`);
    await expect(
      screen.getByTestId("usage-report-claude").locator("svg path").first(),
    ).toHaveAttribute("d", claudePath);
    await expect(
      screen.getByTestId("usage-report-codex").locator("svg path").first(),
    ).toHaveAttribute("d", codexPath);
  });

  test("hidden usage sends no requests until opened", async ({ page }) => {
    test.setTimeout(180_000);
    const usage = await installUsageReportsFixture(page, {
      lists: [() => claudeAndCodexReports()],
    });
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
    const usage = await installUsageReportsFixture(page, {
      lists: [() => claudeAndCodexReports()],
    });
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
                {
                  id: "five_hour",
                  label: "Session",
                  shortLabel: "5h",
                  summary: true,
                  usedPct: 100,
                },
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
                {
                  id: "five_hour",
                  label: "Session",
                  shortLabel: "5h",
                  summary: true,
                  usedPct: 31,
                },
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
                {
                  id: "five_hour",
                  label: "Session",
                  shortLabel: "5h",
                  summary: true,
                  usedPct: 31,
                },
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
                      {
                        id: "five_hour",
                        label: "Session",
                        shortLabel: "5h",
                        summary: true,
                        usedPct,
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
    await expectPinnedUsage(page, ["31% 5h"]);
    const initialRequests = usage.listRequests();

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
});

const EXHAUSTION_CLOCK = /^runs out (?:[A-Z][a-z]{2} )?\d{1,2}:\d{2}(?: [AP]M)?$/;

async function expectLoginErrors(page: Page, lines: string[]) {
  const card = page.getByTestId("usage-report-login-journey:account");
  await expect(card.getByTestId("usage-login-error")).toHaveText(lines.join("\n"));
}

async function expectLoginUsageOnly(page: Page, percentage: string) {
  const card = page.getByTestId("usage-report-login-journey:account");
  await expect(card.getByText(new RegExp(`^${percentage}(?:$| ·)`))).toBeVisible();
  await expect(card.getByTestId("usage-login-error")).toHaveCount(0);
}

async function expectRetainedLoginUsage(page: Page, message: string) {
  const card = page.getByTestId("usage-report-login-journey:account");
  await expect(card.getByText(/^42% used(?:$| ·)/)).toBeVisible();
  await expect(card.getByTestId("usage-login-error")).toHaveText(message);
  await expect(card.getByText("Reset time passed", { exact: false })).toBeVisible();
}

function expectUsageRefreshError(page: Page) {
  return expect(
    usageModal(page).getByRole("alert").getByText("Unable to refresh usage", { exact: true }),
  );
}

async function delayCardRefreshResponse(
  page: Page,
  transport: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
) {
  await expect(page.getByRole("button", { name: "Refresh all", exact: true })).toBeEnabled({
    timeout: 30_000,
  });
  transport.holdNextServerMessage("usage.list_reports.response");
  await refreshLoginUsage(page);
  await transport.waitForHeldServerMessage("usage.list_reports.response");
}

function usageReading(observed: Date, usedPct: number): UsageReport {
  return {
    status: "available",
    observedAt: observed.toISOString(),
    windows: [
      {
        id: "session",
        label: "Session",
        usedPct,
        durationSeconds: 18_000,
        resetsAt: new Date(observed.getTime() + 4 * 3_600_000).toISOString(),
      },
    ],
  };
}

async function expectQuota(page: Page, amount: string, forecast: string | RegExp | null) {
  const usage = usageModal(page);
  await expect(usage.getByText(amount, { exact: true })).toBeVisible();
  await expect(usage.getByText(/^resets in /)).toBeVisible();
  if (forecast === null) {
    await expect(usage.getByRole("checkbox", { name: /^Pin Claude Session/ })).toHaveAccessibleName(
      /^Pin Claude Session, \d+% used · resets in [^·]+ · [^·]+$/,
    );
    await expect(usage.getByText(/^runs out /)).toBeHidden();
    return;
  }
  await expect(usage.getByText(forecast)).toBeVisible();
}

async function timeOutUsageRefresh(
  page: Page,
  transport: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
) {
  const refresh = page.getByRole("button", { name: "Refresh all", exact: true });
  await expect(refresh).toBeEnabled({ timeout: 30_000 });
  transport.holdNextClientRequest("usage.list_reports.request");
  await refreshAllUsage(page);
  await transport.waitForHeldClientRequest();
  await expect(refresh).toBeDisabled();
  await advanceUsageClock(page, 61_000);
  await expect(refresh).toBeEnabled();
}

async function openCompactUsageWithClock(page: Page, now: Date) {
  await page.setViewportSize(COMPACT);
  await page.clock.install({ time: now });
  await gotoAppShell(page);
  await openCompactSidebar(page);
  await openUsageFromItem(page);
}

async function advanceUsageClock(page: Page, milliseconds: number) {
  await page.clock.fastForward(milliseconds);
}
