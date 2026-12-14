import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

const PHONE = { width: 354, height: 760 };
const DESKTOP = { width: 1280, height: 900 };
const INBOX = "places-inbox";
const DEPLOYS = "places-deploys";

function pluginSource(items: { section: "header" | "footer"; id: string; title: string }[]) {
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

const PLUGINS = {
  [INBOX]: pluginSource([{ section: "header", id: "inbox", title: "Inbox" }]),
  [DEPLOYS]: pluginSource([
    { section: "header", id: "deploys", title: "Deploys" },
    { section: "footer", id: "linear", title: "Linear" },
  ]),
};

async function installPlugins(ids: (keyof typeof PLUGINS)[]) {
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
    await writeFile(path.join(directory, "index.client.tsx"), PLUGINS[id]);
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

/** Set PASEO_QA_SCREENSHOT_DIR to keep a screenshot of each state. */
async function qaScreenshot(page: Page, name: string) {
  const directory = process.env.PASEO_QA_SCREENSHOT_DIR;
  if (!directory) return;
  await page.waitForTimeout(600);
  await page.addStyleTag({ content: ".__expo_fast_refresh { display: none !important; }" });
  await page.screenshot({ path: path.join(directory, `${name}.png`), fullPage: true });
}

async function openSidebarSettings(page: Page) {
  await page.goto("/settings/sidebar");
  await expect(page.getByText("Sidebar view", { exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
}

function placeCard(page: Page, place: string): Locator {
  return page.locator(`[data-testid="sidebar-nav-section-${place}"]:visible`);
}

async function expectPlaceCards(page: Page, places: string[]) {
  for (const place of ["plugins", "more", "header", "footer"]) {
    await expect(placeCard(page, place)).toHaveCount(places.includes(place) ? 1 : 0);
  }
}

/** A workspace on a phone has no tab bar, so wait for the menu button instead. */
async function gotoWorkspace(page: Page, workspaceId: string) {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
  await expect(page.getByRole("button", { name: "Open menu", exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
}

async function openPhoneSidebar(page: Page, workspaceId: string) {
  await gotoWorkspace(page, workspaceId);
  await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
  await expect(page.locator('[data-testid="sidebar-floating-controls"]:visible')).toBeVisible();
}

async function openMoreSheet(page: Page) {
  await page.locator('[data-testid="sidebar-more"]:visible').click();
  await expect(page.locator('[data-testid="sidebar-more-archived"]:visible')).toBeVisible();
}

function pill(page: Page, pluginId: string, itemId: string): Locator {
  return page.locator(`[data-testid="plugin-sidebar-${pluginId}-${itemId}"]:visible`).first();
}

test.describe("Settings › Sidebar lists the places of the layout on screen", () => {
  // The screenshots kept with PASEO_QA_SCREENSHOT_DIR are reviewed in the dark theme.
  test.use({ colorScheme: "dark" });

  let workspaceId: string;
  let cleanups: (() => Promise<void>)[] = [];

  test.beforeEach(async () => {
    const workspace = await seedWorkspace({ repoPrefix: "sidebar-settings-places-" });
    workspaceId = workspace.workspaceId;
    cleanups = [workspace.cleanup];
  });

  test.afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup();
  });

  test("a stock phone shows Sidebar view, and More keeps Usage and Schedules", async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.addInitScript(() => {
      localStorage.setItem(
        "@paseo:app-settings",
        JSON.stringify({
          sidebarNavItems: [{ key: "schedules", visible: false }],
          sidebarFooterItems: [{ key: "usage", visible: false }],
        }),
      );
    });
    await openSidebarSettings(page);
    await expectPlaceCards(page, []);
    await qaScreenshot(page, "phone-stock-settings");

    await openPhoneSidebar(page, workspaceId);
    await expect(page.locator('[data-testid="sidebar-phone-logo"]:visible')).toBeVisible();
    await qaScreenshot(page, "phone-stock-sidebar");
    await openMoreSheet(page);
    await expect(page.locator('[data-testid="sidebar-usage-icon"]:visible')).toBeVisible();
    await expect(page.locator('[data-testid="sidebar-schedules"]:visible')).toBeVisible();
    await qaScreenshot(page, "phone-stock-more");

    await page.setViewportSize(DESKTOP);
    await openSidebarSettings(page);
    await expectPlaceCards(page, ["footer"]);
    await qaScreenshot(page, "desktop-stock-settings");

    // Crossing the width class switches the page with the sidebar, without a reload.
    await page.setViewportSize(PHONE);
    await expectPlaceCards(page, []);
  });

  test("one header plugin adds a Plugins card", async ({ page }) => {
    cleanups.push(await installPlugins([INBOX]));
    await page.setViewportSize(PHONE);
    await gotoWorkspace(page, workspaceId);
    await approveClientPluginsInUi(page, [INBOX]);
    await openSidebarSettings(page);
    await expectPlaceCards(page, ["plugins"]);
    // One pill has nothing to reorder, so its row has no arrows.
    await expect(placeCard(page, "plugins").getByTestId(/^sidebar-nav-move-/)).toHaveCount(0);
    await qaScreenshot(page, "phone-one-plugin-settings");
    await openPhoneSidebar(page, workspaceId);
    await expect(pill(page, INBOX, "inbox")).toBeVisible();
    await qaScreenshot(page, "phone-one-plugin-sidebar");
  });

  test("arrows reorder pills within Plugins, and footer plugins get a More menu card", async ({
    page,
  }) => {
    cleanups.push(await installPlugins([INBOX, DEPLOYS]));
    await page.setViewportSize(PHONE);
    await gotoWorkspace(page, workspaceId);
    await approveClientPluginsInUi(page, [INBOX, DEPLOYS]);
    await openSidebarSettings(page);
    await expectPlaceCards(page, ["plugins", "more"]);
    const plugins = placeCard(page, "plugins");
    const inboxKey = `plugin:${INBOX}:inbox`;
    const deploysKey = `plugin:${DEPLOYS}:deploys`;
    const firstKey = (await plugins
      .getByTestId(/^sidebar-nav-item-/)
      .first()
      .getAttribute("data-testid"))!.replace("sidebar-nav-item-", "");
    const secondKey = firstKey === inboxKey ? deploysKey : inboxKey;
    await expect(plugins.getByTestId(`sidebar-nav-move-up-${firstKey}`)).toBeDisabled();
    const more = placeCard(page, "more");
    await expect(more.getByTestId(`sidebar-nav-item-plugin:${DEPLOYS}:linear`)).toBeVisible();
    await expect(more.getByTestId(/^sidebar-nav-move-/)).toHaveCount(0);
    await qaScreenshot(page, "phone-two-plus-one-settings");

    await plugins.getByTestId(`sidebar-nav-move-up-${secondKey}`).click();
    await expect(plugins.getByTestId(/^sidebar-nav-item-/).first()).toHaveAttribute(
      "data-testid",
      `sidebar-nav-item-${secondKey}`,
    );
    await qaScreenshot(page, "phone-two-plus-one-settings-moved");

    await openPhoneSidebar(page, workspaceId);
    const [first, second] =
      secondKey === inboxKey
        ? [
            [INBOX, "inbox"],
            [DEPLOYS, "deploys"],
          ]
        : [
            [DEPLOYS, "deploys"],
            [INBOX, "inbox"],
          ];
    const firstBox = (await pill(page, first[0]!, first[1]!).boundingBox())!;
    const secondBox = (await pill(page, second[0]!, second[1]!).boundingBox())!;
    expect(firstBox.x < secondBox.x || firstBox.y < secondBox.y).toBe(true);
    await qaScreenshot(page, "phone-two-plus-one-sidebar");
    await openMoreSheet(page);
    await qaScreenshot(page, "phone-two-plus-one-more");

    await page.setViewportSize(DESKTOP);
    await openSidebarSettings(page);
    await expectPlaceCards(page, ["header", "footer"]);
    await qaScreenshot(page, "desktop-two-plus-one-settings");
  });
});
