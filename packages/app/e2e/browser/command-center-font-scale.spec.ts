import type { Locator, Page } from "@playwright/test";
import { expect, test as base } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  expectCommandCenterTab,
  openCommandCenter,
  selectCommandCenterTab,
} from "../support/helpers/command-center";
import { getServerId } from "../support/helpers/server-id";
import {
  archiveInOrder,
  openArchivedTabFromSidebarFooter,
  seedRepo,
} from "../support/helpers/sidebar-archived";

const BASE_SIZE = 14;
const LIVE_TITLE = "Active workspace";
const ARCHIVED_TITLE = "Archived workspace";
const TABS = ["Workspaces", "Archived"] as const;
type Tab = (typeof TABS)[number];
type WorkspaceRows = Record<Tab, { id: string; title: string }>;

const test = base.extend<{ workspaceRows: WorkspaceRows }>({
  workspaceRows: async ({ page }, provide) => {
    const repo = await seedRepo(LIVE_TITLE);
    try {
      const archivedId = await repo.addWorkspace(ARCHIVED_TITLE);
      await archiveInOrder(repo.client, [archivedId]);
      await gotoAppShell(page);
      await provide({
        Workspaces: { id: repo.workspaceId, title: LIVE_TITLE },
        Archived: { id: archivedId, title: ARCHIVED_TITLE },
      });
    } finally {
      await repo.cleanup();
    }
  },
});

test.use({ viewport: { width: 1280, height: 900 } });

async function setInterfaceSize(page: Page, size: number) {
  await page.evaluate((value) => {
    const key = "@paseo:app-settings";
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...settings, uiBaseFontSize: value }));
  }, size);
  await page.reload();
}

async function openWorkspaceRow(page: Page, tab: Tab, target: WorkspaceRows[Tab], size: number) {
  await setInterfaceSize(page, size);
  const panel =
    tab === "Archived"
      ? await openArchivedTabFromSidebarFooter(page)
      : await openCommandCenter(page);
  if (tab === "Archived") {
    await expectCommandCenterTab(panel, tab);
  } else {
    await selectCommandCenterTab(panel, tab);
  }
  const workspaceId = `command-center-workspace-${getServerId()}:${target.id}`;
  // The active workspace's test ID belongs to the content, inside the full-height press target.
  const row =
    tab === "Archived"
      ? panel.getByTestId(workspaceId)
      : panel.getByRole("button").filter({ has: page.getByTestId(workspaceId) });
  const title = row.getByText(target.title, { exact: true });
  const subtitle = row.getByTestId("command-center-workspace-subtitle");
  await expect(title).toHaveCSS("font-size", `${size}px`, { timeout: 15_000 });
  await expect(subtitle).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  return { row, title, subtitle };
}

async function rowHeight(row: Locator) {
  const box = await row.boundingBox();
  if (!box) throw new Error("Workspace row has no bounding box");
  return box.height;
}

async function expectScaledRowHeight(row: Locator, expected: number, label: string) {
  await expect
    .soft(async () => {
      const height = await rowHeight(row);
      expect(
        Math.abs(height - expected),
        `${label} row height: expected ${expected}px, measured ${height}px`,
      ).toBeLessThanOrEqual(1);
    })
    .toPass({ timeout: 3_000 });
}

async function expectUnclipped(text: Locator, label: string) {
  await expect
    .soft(async () => {
      const { scrollHeight, clientHeight } = await text.evaluate((element) => ({
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      }));
      expect(
        scrollHeight,
        `${label} is clipped (scrollHeight=${scrollHeight}, clientHeight=${clientHeight})`,
      ).toBeLessThanOrEqual(clientHeight);
    })
    .toPass({ timeout: 3_000 });
}

for (const tab of TABS) {
  test(`keeps the default row and title line heights in ${tab}`, async ({
    page,
    workspaceRows,
  }) => {
    const { row, title, subtitle } = await openWorkspaceRow(
      page,
      tab,
      workspaceRows[tab],
      BASE_SIZE,
    );
    await expect.poll(() => rowHeight(row)).toBe(46);
    await expect(title).toHaveCSS("line-height", "18px");
    await expectUnclipped(title, `${tab} at ${BASE_SIZE}px title`);
    await expectUnclipped(subtitle, `${tab} at ${BASE_SIZE}px subtitle`);
  });

  test(`scales workspace rows with the interface font size in ${tab}`, async ({
    page,
    workspaceRows,
  }) => {
    test.setTimeout(120_000);
    const baseline = await openWorkspaceRow(page, tab, workspaceRows[tab], BASE_SIZE);
    const baseHeight = await rowHeight(baseline.row);

    for (const size of [17, 21]) {
      const { row, title, subtitle } = await openWorkspaceRow(page, tab, workspaceRows[tab], size);
      const label = `${tab} at ${size}px`;
      await expectScaledRowHeight(row, Math.round((baseHeight * size) / BASE_SIZE), label);
      await expectUnclipped(title, `${label} title`);
      await expectUnclipped(subtitle, `${label} subtitle`);
    }
  });
}
