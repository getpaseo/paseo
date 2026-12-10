import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { expect, type Locator, type Page } from "@playwright/test";
import { chooseFromPhoneMore } from "./phone-sidebar";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { pluginRequirements } from "./plugin-fixture";
import { waitForSettledPosition } from "./sheet-layout";

/** Real usage-source plugin; its long report makes the Usage modal scroll. */
export async function installTallUsageSource() {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-tall-usage-"));
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const cleanup = async () => {
    try {
      await client.removePlugin("tall-usage");
      await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({
        id: "tall-usage",
        requirements: pluginRequirements,
      }),
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      `
import { z } from "zod";
export default function contribute(server) {
  server.registerUsageSource({
    id: "tall-usage", label: "Scrolling account", input: z.object({}),
    discover: async () => [{key: "scrolling-account", input: {}}],
    fetch: async () => ({ status: "available", windows: Array.from({ length: 20 }, (_, i) => ({
      id: String(i), label: "Window " + (i + 1), usedPct: 25,
    })) }),
  });
  return () => {};
}
`,
    );
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: directory });
    return { cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

const PLUGINS_DIR = path.resolve(__dirname, "../../../../../plugins");

function sourceIcon(plugin: string): string {
  return readFileSync(path.join(PLUGINS_DIR, plugin, "icon.svg"), "utf8");
}

function inOneDay(): string {
  return new Date(Date.now() + 24 * 60 * 60_000).toISOString();
}

/** Claude and Codex reports shaped like the built-in sources report them. */
export function claudeAndCodexReports(): UsageReportEntry[] {
  const fetchedAt = new Date().toISOString();
  return [
    {
      id: "claude:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "claude",
      sourceLabel: "Claude",
      icon: sourceIcon("claude-usage-source"),
      report: {
        status: "available",
        planLabel: "Max",
        windows: [
          {
            id: "five_hour",
            label: "Session",
            shortLabel: "5h",
            summary: true,
            usedPct: 31,
            resetsAt: inOneDay(),
          },
          {
            id: "weekly",
            label: "Weekly",
            shortLabel: "wk",
            summary: true,
            usedPct: 54,
            resetsAt: inOneDay(),
          },
        ],
      },
    },
    {
      id: "codex:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "codex",
      sourceLabel: "Codex",
      icon: sourceIcon("codex-usage-source"),
      report: {
        status: "available",
        planLabel: "Pro",
        windows: [
          {
            id: "session",
            label: "Session",
            shortLabel: "5h",
            summary: true,
            usedPct: 7,
            resetsAt: inOneDay(),
          },
          {
            id: "weekly",
            label: "Weekly",
            shortLabel: "wk",
            summary: true,
            usedPct: 12,
            resetsAt: inOneDay(),
          },
        ],
      },
    },
  ];
}

/**
 * Four accounts with numbered fields beside their windows, shaped like the built-in sources report
 * them: Claude's extra usage spend, Codex credits, OpenRouter spend, and Cursor's plan spend.
 */
export function usageReportsWithBalances(): UsageReportEntry[] {
  const [claude, codex] = claudeAndCodexReports();
  const fetchedAt = new Date().toISOString();
  return [
    withNumberedFields(claude!, {
      balances: [
        {
          id: "extra_usage_monthly",
          label: "Extra usage",
          shortLabel: "extra",
          used: 14,
          remaining: 36,
          limit: 50,
          unit: "usd",
        },
      ],
      details: [{ id: "extra_usage", label: "Extra usage", value: "Enabled" }],
    }),
    withNumberedFields(codex!, {
      balances: [
        { id: "credits", label: "Credits", shortLabel: "cr", remaining: 420, unit: "credits" },
      ],
    }),
    {
      id: "openrouter:key",
      account: { label: "API key spend" },
      fetchedAt,
      sourceId: "openrouter",
      sourceLabel: "OpenRouter",
      report: {
        status: "available",
        windows: [],
        balances: [
          {
            id: "spend_daily",
            label: "Spent today (UTC)",
            shortLabel: "today",
            used: 1.25,
            unit: "usd",
          },
          {
            id: "spend_monthly",
            label: "Spent this month (UTC)",
            shortLabel: "mo",
            used: 38,
            unit: "usd",
          },
        ],
      },
    },
    {
      id: "cursor:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "cursor",
      sourceLabel: "Cursor",
      icon: sourceIcon("cursor-usage-source"),
      report: {
        status: "available",
        windows: [
          { id: "plan_usage", label: "Total", shortLabel: "mo", summary: true, usedPct: 47 },
        ],
        balances: [
          {
            id: "plan_usage",
            label: "Plan usage",
            shortLabel: "",
            used: 23.5,
            limit: 50,
            unit: "usd",
          },
        ],
      },
    },
  ];
}

function withNumberedFields(
  entry: UsageReportEntry,
  fields: { balances: AvailableBalances; details?: AvailableDetails },
): UsageReportEntry {
  if (entry.report.status !== "available") return entry;
  return { ...entry, report: { ...entry.report, ...fields } };
}

type AvailableReport = Extract<UsageReportEntry["report"], { status: "available" }>;
type AvailableBalances = NonNullable<AvailableReport["balances"]>;
type AvailableDetails = NonNullable<AvailableReport["details"]>;

/** The first visible match: the shell keeps a compact copy of the sidebar mounted. */
function visible(page: Page, testID: string): Locator {
  return page.locator(`[data-testid="${testID}"]:visible`).first();
}

/** The sidebar footer's Usage item: its placeholder, its summary, or the plain Usage row. */
export function usageItem(page: Page): Locator {
  return visible(page, "sidebar-usage");
}

/** The Usage modal's body: a dialog on wide layouts, a bottom sheet on compact ones. */
export function usageModal(page: Page): Locator {
  return visible(page, "usage-modal-body");
}

/** The Usage modal's cards, top to bottom, by report id. */
export async function expectUsageCardOrder(page: Page, reportIds: string[]): Promise<void> {
  const cards = usageModal(page).locator('[data-testid^="usage-report-"]');
  await expect(cards).toHaveCount(reportIds.length);
  await expect
    .poll(() =>
      cards.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-testid")?.slice("usage-report-".length)),
      ),
    )
    .toEqual(reportIds);
}

/** Turns a source on or off from the Sources page in Usage Settings, by report id. */
export async function setUsageCardOn(page: Page, reportId: string, on: boolean): Promise<void> {
  await openUsageSources(page);
  const item = visible(page, `usage-source-toggle-${reportId}`);
  const checked = (await item.getAttribute("aria-checked")) === "true";
  if (checked !== on) {
    await item.click();
    await expect(item).toHaveAttribute("aria-checked", String(on));
  }
  await closeUsageOptions(page);
}

/** Opens the Sources submenu inside Usage Settings (flyout on wide, in-place page on compact). */
export async function openUsageSources(page: Page): Promise<void> {
  await openUsageOptions(page);
  await visible(page, "usage-options-sources").click();
  await expect(page.locator('[data-testid^="usage-source-toggle-"]:visible').first()).toBeVisible();
}

/** Drags a card by its handle until it sits above another card, with the mouse. */
export async function dragUsageCardAbove(
  page: Page,
  reportId: string,
  targetReportId: string,
): Promise<void> {
  const card = usageModal(page).getByTestId(`usage-report-${reportId}`);
  const target = usageModal(page).getByTestId(`usage-report-${targetReportId}`);
  await card.hover();
  const handle = await card.getByTestId("usage-card-drag-handle").boundingBox();
  const targetBox = await target.boundingBox();
  if (!handle || !targetBox) throw new Error("Both cards must be on screen to drag.");
  const x = handle.x + handle.width / 2;
  await page.mouse.move(x, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, handle.y + handle.height / 2 - 10, { steps: 3 });
  await page.mouse.move(x, targetBox.y + 4, { steps: 12 });
  await page.mouse.up();
}

/**
 * Starts recording where the cards are painted on every frame after the next mouse release.
 * Call the returned function to stop and read the frames, each as "id@top" for every card.
 */
export async function recordUsageCardPositionsAfterRelease(
  page: Page,
): Promise<() => Promise<string[]>> {
  const recording = await usageModal(page).evaluateHandle((modal) => {
    const state = { released: false, stopped: false, frames: [] as string[] };
    const markReleased = () => {
      state.released = true;
    };
    window.addEventListener("mouseup", markReleased, { capture: true, once: true });
    const recordFrame = () => {
      if (state.stopped) return;
      if (state.released) {
        const cards = Array.from(modal.querySelectorAll('[data-testid^="usage-report-"]'));
        state.frames.push(
          cards
            .map((card) => {
              const id = card.getAttribute("data-testid")?.slice("usage-report-".length);
              return `${id}@${Math.round(card.getBoundingClientRect().top)}`;
            })
            .join(" "),
        );
      }
      requestAnimationFrame(recordFrame);
    };
    requestAnimationFrame(recordFrame);
    return state;
  });
  return () =>
    recording.evaluate((state) => {
      state.stopped = true;
      return state.frames;
    });
}

/** Each pinned value as it reads: a percent or amount and its short label, "31% 5h". */
export async function expectPinnedUsage(
  page: Page,
  values: ReadonlyArray<string | RegExp>,
): Promise<void> {
  const pinned = usageItem(page).getByTestId("sidebar-usage-pinned-value");
  await expect(pinned).toHaveText(values);
}

/** Drags the docked sidebar's edge to a page x; the sidebar stops at its own minimum and maximum. */
export async function resizeSidebarTo(page: Page, x: number): Promise<void> {
  const handle = page.getByTestId("left-sidebar-resize-handle");
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
}

function pinnedValue(page: Page, text: string): Locator {
  const item = usageItem(page);
  // The item also holds hidden copies of its values that it measures, without the test id.
  return item.getByTestId("sidebar-usage-pinned-value").and(item.getByText(text, { exact: true }));
}

/** One pinned value, by its text, can be seen. */
export async function expectPinnedValueShown(page: Page, text: string): Promise<void> {
  await expect(pinnedValue(page, text)).toBeInViewport();
}

/** One pinned value, by its text, is cut off past the summary's last line. */
export async function expectPinnedValueCutOff(page: Page, text: string): Promise<void> {
  await expect(pinnedValue(page, text)).not.toBeInViewport();
}

/** Every pinned value can be seen: none is cut off at the end of the Usage item. */
export async function expectEveryPinnedValueShown(page: Page): Promise<void> {
  const pinned = usageItem(page).getByTestId("sidebar-usage-pinned-value");
  for (const value of await pinned.all()) await expect(value).toBeInViewport();
}

/** With the Usage item off in the sidebar, the footer has no Usage item, only the Usage icon. */
export async function expectNoUsageItem(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="sidebar-usage"]:visible')).toHaveCount(0);
  await expect(page.locator('[data-testid="sidebar-usage-icon"]:visible')).toBeVisible();
}

/** A window or balance row, which is itself the pin toggle: "Claude", "Session". */
export function pinRow(scope: Locator, source: string, row: string): Locator {
  // The row's label goes on with its percent and reset: "Pin Claude Session, 31% · resets in 2h".
  return scope.getByRole("checkbox", { name: new RegExp(`^Pin ${source} ${row}, `) });
}

/**
 * A report card whose window rows do not pin: no pin toggle, no pin glyph, and nothing focusable
 * but the header's buttons, so no row presses or highlights on hover.
 */
export async function expectUnpinnableRows(card: Locator): Promise<void> {
  await expect(card.getByRole("checkbox")).toHaveCount(0);
  await expect(card.locator('[data-testid^="usage-pin-"]')).toHaveCount(0);
  const focusable = await card
    .locator("[tabindex]")
    .evaluateAll((nodes) => nodes.filter((node) => node.getAttribute("role") !== "button").length);
  expect(focusable).toBe(0);
}

export async function togglePin(scope: Locator, source: string, window: string) {
  const row = pinRow(scope, source, window);
  const pinned = await row.isChecked();
  await row.click();
  await expect(row).toBeChecked({ checked: !pinned });
}

/**
 * The footer's Usage icon, there while the Usage item is off. On a phone the sidebar drawer has to
 * be open.
 */
export async function openUsageFromIcon(page: Page): Promise<void> {
  const icon = visible(page, "sidebar-usage-icon");
  await expect(icon).toHaveAccessibleName("Usage");
  await icon.click({ timeout: 30_000 });
  await expect(usageModal(page)).toBeVisible();
}

/** With the Usage item off, a phone offers Usage as a row of the More sheet. */
export async function openUsageFromPhoneMore(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="sidebar-usage"]:visible')).toHaveCount(0);
  await chooseFromPhoneMore(page, "Usage");
  await expect(usageModal(page)).toBeVisible();
}

/**
 * The footer's Usage item, in whichever state it is: loading, the summary, or the Usage row. On a
 * phone the sidebar drawer has to be open.
 */
export async function openUsageFromItem(page: Page): Promise<void> {
  await usageItem(page).click({ timeout: 30_000 });
  await expect(usageModal(page)).toBeVisible();
}

/**
 * Taps the Usage item on the first frame a tap at its center would reach it, as a quick thumb does
 * while the compact sidebar slides open. Playwright's own click could land later.
 */
export async function tapUsageItemOnceReachable(page: Page): Promise<void> {
  const center = await page.waitForFunction(
    () => {
      const items = [...document.querySelectorAll('[data-testid="sidebar-usage"]')];
      for (const item of items) {
        const box = item.getBoundingClientRect();
        const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const hit = document.elementFromPoint(point.x, point.y);
        if (hit && item.contains(hit)) return point;
      }
      return null;
    },
    undefined,
    { polling: "raf" },
  );
  const point = await center.jsonValue();
  if (point === null) throw new Error("The Usage item never became reachable.");
  await page.mouse.click(point.x, point.y);
}

/** Puts a pointer down on the Usage item and keeps it there, as a tap still in progress. */
export async function pressUsageItem(page: Page): Promise<void> {
  await usageItem(page).hover();
  await page.mouse.down();
}

/** Lifts the pointer from a press on the Usage item, however the item changed meanwhile. */
export async function liftPressOpensUsage(page: Page): Promise<void> {
  await page.mouse.up();
  await expect(usageModal(page)).toBeVisible();
}

export async function openUsageFromItemWithPressFeedback(page: Page): Promise<void> {
  const summary = page.getByRole("button", { name: /^Usage:/ });
  await summary.hover();
  const hoveredFill = await summary.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await page.mouse.down();
  await expect(summary).not.toHaveCSS("background-color", hoveredFill);
  await page.mouse.up();
  await expect(usageModal(page)).toBeVisible();
}

/** Scrolls the Usage modal's body with the mouse wheel, as a user does. */
export async function scrollUsage(page: Page, deltaY: number): Promise<void> {
  const body = await usageModal(page).boundingBox();
  const viewport = page.viewportSize();
  if (!body || !viewport) throw new Error("Usage must be open before scrolling it.");
  // The middle of the part of the body on screen; the body itself runs past the viewport.
  const top = Math.max(body.y, 0);
  const bottom = Math.min(body.y + body.height, viewport.height);
  await page.mouse.move(body.x + body.width / 2, (top + bottom) / 2);
  await page.mouse.wheel(0, deltaY);
}

/** Reach a window with the wheel even when other reports follow its card. */
export async function scrollUsageToWindow(page: Page, label: string): Promise<void> {
  const target = await usageModal(page).getByText(label, { exact: true }).boundingBox();
  const viewport = page.viewportSize();
  if (!target || !viewport) throw new Error("Usage window must exist before scrolling to it.");
  await scrollUsage(page, target.y + target.height / 2 - viewport.height / 2);
}

/** The modal's own Close button. */
export async function closeUsage(page: Page): Promise<void> {
  await visible(page, "usage-modal").getByRole("button", { name: "Close", exact: true }).click();
  await expect(usageModal(page)).toHaveCount(0);
}

/** A tap on the backdrop above the bottom sheet. */
export async function closeUsageFromBackdrop(page: Page): Promise<void> {
  const sheet = usageModal(page);
  await waitForSettledPosition(sheet);
  const bounds = await visible(page, "usage-modal").boundingBox();
  if (!bounds) throw new Error("Usage must be open before closing it.");
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y / 2);
  await expect(sheet).toHaveCount(0);
}

function summaryInSidebarSwitch(page: Page): Locator {
  return page.getByRole("switch", { name: "Summary in sidebar", exact: true });
}

/** Turns the sidebar Usage summary on or off from the Usage modal's Settings. */
export async function setSummaryInSidebar(page: Page, on: boolean): Promise<void> {
  await openUsageOptions(page);
  await summaryInSidebarSwitch(page).click();
  await expectSummaryInSidebar(page, on);
}

export async function expectSummaryInSidebar(page: Page, on: boolean): Promise<void> {
  await openUsageOptions(page);
  await expect(summaryInSidebarSwitch(page)).toBeChecked({ checked: on });
  await closeUsageOptions(page);
}

/** Open the cog's settings popover or compact sheet. */
export async function openUsageOptions(page: Page): Promise<void> {
  if (!(await visible(page, "usage-display-used").isVisible())) {
    await visible(page, "usage-options-menu").click();
  }
  await expect(visible(page, "usage-display-used")).toBeVisible();
}

/** Picks the host Usage shows, from the Host row of its Settings. */
export async function pickUsageHost(page: Page, serverId: string): Promise<void> {
  await openUsageOptions(page);
  await visible(page, "usage-options-host").click();
  await visible(page, `usage-options-host-${serverId}`).click();
  await expect(page.getByTestId("usage-display-used")).toHaveCount(0);
}

/** The host Usage shows, under its title; absent with a single host. */
export function usageModalHost(page: Page): Locator {
  return visible(page, "usage-modal-host");
}

export function usageOptionsSurface(page: Page): Locator {
  return page
    .locator(
      '[data-testid="usage-options-surface"]:visible, [data-testid="usage-options-surface-content"]:visible',
    )
    .first();
}

export async function expectUsageOptionsFitContent(page: Page): Promise<void> {
  await waitForSettledPosition(usageOptionsSurface(page));
  const surface = await usageOptionsSurface(page).boundingBox();
  const fields = await page.getByTestId("usage-options-fields").boundingBox();
  if (!surface || !fields) throw new Error("Settings must be visible before measuring its fit.");
  expect(surface.y + surface.height - (fields.y + fields.height)).toBeLessThanOrEqual(10);
}

export async function closeUsageOptions(page: Page): Promise<void> {
  await waitForSettledPosition(usageOptionsSurface(page));
  await page.mouse.click(0, 0);
  await expect(page.getByTestId("usage-display-used")).toHaveCount(0);
  await expect(page.locator('[data-testid^="usage-source-toggle-"]:visible')).toHaveCount(0);
}

export async function showUsageAs(page: Page, displayAs: "used" | "remaining") {
  await openUsageOptions(page);
  await visible(page, `usage-display-${displayAs}`).click();
  await expect(visible(page, `usage-display-${displayAs}`)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await closeUsageOptions(page);
}

export async function refreshAllUsage(page: Page): Promise<void> {
  await visible(page, "usage-refresh-all").click();
}

/** Opens the compact sidebar drawer. */
export async function openCompactSidebar(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
}

export async function expectCompactSidebarOpen(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Close menu", exact: true })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
}

type SeededUsagePin =
  | { sourceId: string; windowId: string }
  | { sourceId: string; balanceId: string };

/** Starts the device with these values pinned to the sidebar summary, as Usage would save them. */
export async function seedUsagePins(page: Page, pins: SeededUsagePin[]): Promise<void> {
  await page.addInitScript((seededPins) => {
    const key = "@paseo:app-settings";
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (settings.usage) return;
    localStorage.setItem(
      key,
      JSON.stringify({
        ...settings,
        usage: { displayAs: "used", pins: seededPins, serverId: null },
      }),
    );
  }, pins);
}

/** Where the footer's top edge and the Usage item were painted in one frame. */
export interface UsageItemFrame {
  time: number;
  footerTop: number;
  itemTop: number | null;
  itemHeight: number | null;
  /** The item's accessible name, which says whether it is loading. */
  itemName: string | null;
  busy: boolean;
}

declare global {
  interface Window {
    __usageItemFrames?: UsageItemFrame[];
  }
}

/** From the first frame on, records where the sidebar footer and its Usage item paint. */
export async function recordUsageItemFramesFromLoad(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const frames: UsageItemFrame[] = [];
    window.__usageItemFrames = frames;
    const shown = (testID: string) =>
      Array.from(document.querySelectorAll(`[data-testid="${testID}"]`)).find(
        (node) => node.getClientRects().length > 0,
      );
    const tick = (time: number) => {
      const footer = shown("sidebar-footer");
      if (footer) {
        const item = shown("sidebar-usage");
        const itemRect = item?.getBoundingClientRect();
        frames.push({
          time: Math.round(time),
          footerTop: Math.round(footer.getBoundingClientRect().top),
          itemTop: itemRect ? Math.round(itemRect.top) : null,
          itemHeight: itemRect ? Math.round(itemRect.height) : null,
          itemName: item?.getAttribute("aria-label") ?? null,
          busy: item?.getAttribute("aria-busy") === "true",
        });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

export async function readUsageItemFrames(page: Page): Promise<UsageItemFrame[]> {
  return page.evaluate(() => window.__usageItemFrames ?? []);
}

function usageItemState(frame: UsageItemFrame): "missing" | "loading" | "entry" | "summary" {
  if (frame.itemName === null) return "missing";
  if (frame.busy) return "loading";
  return frame.itemName === "Usage" ? "entry" : "summary";
}

/**
 * From the footer's first painted frame until now, the Usage item was always there and never
 * moved: the footer's top edge, the item's top and its height held in every frame. It showed its
 * placeholder and then went straight to what it settled on, the summary or the plain Usage row.
 */
export async function expectUsageItemHeldItsPlace(
  page: Page,
  settledOn: "summary" | "entry",
): Promise<void> {
  // The DOM can settle before the recorder's next frame: wait for a frame of the settled state.
  await expect
    .poll(async () => (await readUsageItemFrames(page)).map(usageItemState).at(-1))
    .toBe(settledOn);
  const frames = await readUsageItemFrames(page);
  const [first] = frames;
  const moved = frames.filter(
    (frame) =>
      frame.footerTop !== first!.footerTop ||
      frame.itemTop !== first!.itemTop ||
      frame.itemHeight !== first!.itemHeight,
  );
  expect(moved, JSON.stringify(frames.slice(0, 40))).toEqual([]);
  const states = frames
    .map(usageItemState)
    .filter((state, index, all) => index === 0 || state !== all[index - 1]);
  expect(states).toEqual(["loading", settledOn]);
}

/** The Usage item is on screen as a busy placeholder named Usage, before any report arrives. */
export async function expectUsageItemLoading(page: Page): Promise<void> {
  const item = usageItem(page);
  await expect(item).toBeVisible();
  await expect(item).toHaveAccessibleName("Usage");
  await expect(item).toHaveAttribute("aria-busy", "true");
  await expect(item.getByText("Loading usage...", { exact: true })).toBeVisible();
}

/** With no pinned value to show, the Usage item is a plain Usage row. */
export async function expectUsageEntryRow(page: Page): Promise<void> {
  const item = usageItem(page);
  await expect(item).toHaveAccessibleName("Usage");
  await expect(item).toHaveText("Usage");
  await expect(item).not.toHaveAttribute("aria-busy", "true");
}

/** The plain Usage row opens Usage. */
export async function openUsageFromEntryRow(page: Page): Promise<void> {
  await expectUsageEntryRow(page);
  await usageItem(page).click();
  await expect(usageModal(page)).toBeVisible();
}
