import path from "node:path";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { openHostSection } from "../support/helpers/settings";
import { getServerId } from "../support/helpers/server-id";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";
import { openPluginPage, openPluginPageActions } from "../support/helpers/plugin-gallery";
import {
  allowPluginExecution,
  declinePluginExecution,
  ensureArtifactsDir,
  expectExecutedPluginMarkers,
  expectExecutedPluginMarkersContain,
  expectPluginApprovalPrompt,
  getExecutedPluginMarkers,
  pluginApprovalSheet,
  reloadKeepingPersistedState,
  withInstalledClientPlugins,
  type ClientProbePluginSpec,
} from "../support/helpers/plugin-execution-approval";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

const ALPHA: ClientProbePluginSpec = {
  id: "alpha-probe",
  name: "Alpha Probe",
  sidebarTitle: "Alpha Probe",
  markerKey: "alpha-probe",
};

const BETA: ClientProbePluginSpec = {
  id: "beta-probe",
  name: "Beta Probe",
  sidebarTitle: "Beta Probe",
  markerKey: "beta-probe",
};

const GAMMA: ClientProbePluginSpec = {
  id: "gamma-probe",
  name: "Gamma Probe",
  sidebarTitle: "Gamma Probe",
  markerKey: "gamma-probe",
};

test("prompts sequentially before evaluating stacked client plugins, holds layout steady, persists decisions, and lets settings allow or block them", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const artifacts = await ensureArtifactsDir(REPO_ROOT);

  await withInstalledClientPlugins([ALPHA, BETA, GAMMA], async () => {
    await gotoAppShell(page);

    await test.step("no client plugin executes before user approval", async () => {
      await expectPluginApprovalPrompt(page, { pluginId: ALPHA.id, progress: "1 of 3" });
      expect(await getExecutedPluginMarkers(page)).toEqual([]);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toHaveCount(0);
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);
      await expect(page.getByText(GAMMA.sidebarTitle, { exact: true })).toHaveCount(0);
      await page.screenshot({ path: path.join(artifacts, "02-after-prompt-1-of-3.png") });
    });

    await test.step("approving the first advances in place with steady button geometry", async () => {
      const sheet = pluginApprovalSheet(page);
      const allowButton = sheet.getByRole("button", { name: "Allow", exact: true });
      const declineButton = sheet.getByRole("button", { name: "Don't allow", exact: true });
      const beforeAllow = await allowButton.boundingBox();
      const beforeDecline = await declineButton.boundingBox();
      expect(beforeAllow).not.toBeNull();
      expect(beforeDecline).not.toBeNull();

      await allowPluginExecution(page);
      await expectPluginApprovalPrompt(page, { pluginId: BETA.id, progress: "2 of 3" });
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey]);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);

      const afterAllow = await allowButton.boundingBox();
      const afterDecline = await declineButton.boundingBox();
      expect(afterAllow).toEqual(beforeAllow);
      expect(afterDecline).toEqual(beforeDecline);
      await page.screenshot({ path: path.join(artifacts, "03-after-prompt-2-of-3.png") });
    });

    await test.step("declining the second and approving the third settles cleanly", async () => {
      await declinePluginExecution(page);
      await expectPluginApprovalPrompt(page, { pluginId: GAMMA.id, progress: "3 of 3" });
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey]);

      await allowPluginExecution(page);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey, GAMMA.markerKey]);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(GAMMA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);
      await page.screenshot({
        path: path.join(artifacts, "04-after-settled-approved-and-declined.png"),
      });
    });

    await test.step("reloading keeps approved plugins active and declined blocked without re-prompting", async () => {
      await reloadKeepingPersistedState(page);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByText(GAMMA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey, GAMMA.markerKey]);
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);
    });

    await test.step("settings surfaces the declined plugin and lets the user allow or block it", async () => {
      await openSettings(page);
      await openHostSection(page, getServerId(), "plugins");
      await expect(page.getByTestId(`plugin-row-${BETA.id}`)).toContainText("blocked");
      await openPluginPage(page, BETA.name, BETA.id);
      await expect(page.getByTestId("plugin-client-blocked-alert")).toBeVisible();
      await page.screenshot({ path: path.join(artifacts, "05-after-settings-blocked-plugin.png") });

      await page.getByTestId("plugin-client-execution-allow").click();
      await expect(page.getByTestId("plugin-client-blocked-alert")).toHaveCount(0);
      await expectExecutedPluginMarkersContain(page, BETA.markerKey);

      await openPluginPageActions(page, BETA.name);
      await page.getByRole("menuitem", { name: "Block on this device", exact: true }).click();
      await expect(page.getByTestId("plugin-client-blocked-alert")).toBeVisible();
    });
  });
});

test("presents the queued approval bottom sheet cleanly on compact viewports and closes cleanly on dismiss", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const artifacts = await ensureArtifactsDir(REPO_ROOT);

  await withInstalledClientPlugins([ALPHA, BETA], async () => {
    await gotoAppShell(page);

    await test.step("shows the first prompt in a compact bottom sheet", async () => {
      await expectPluginApprovalPrompt(page, { pluginId: ALPHA.id, progress: "1 of 2" });
      await waitForSettledPosition(pluginApprovalSheet(page));
      expect(await getExecutedPluginMarkers(page)).toEqual([]);
      await page.screenshot({ path: path.join(artifacts, "06-after-compact-sheet-1-of-2.png") });
    });

    await test.step("approves the first and dismisses the remaining queue cleanly", async () => {
      await allowPluginExecution(page);
      await expectPluginApprovalPrompt(page, { pluginId: BETA.id, progress: "2 of 2" });
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey]);

      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey]);
    });
  });
});
