import { expect, test } from "../support/fixtures";
import { withNavigationLifetimeProbe } from "../support/helpers/plugin-navigation-lifetime";

test("plugin clients survive browser Back/Forward and reload-then-Back, keep audio working, and tear down immediately on host removal", async ({
  page,
  withWorkspace,
}) => {
  test.setTimeout(120_000);
  await withNavigationLifetimeProbe(page, withWorkspace, async (probe) => {
    await test.step("opening a workspace starts the plugin once", async () => {
      await probe.openWorkspaceAndApprovePlugin();
      await probe.expectCounts({ starts: 1, stops: 0 });
    });

    await test.step("Back and Forward between workspace and Settings keeps the plugin running", async () => {
      await probe.openSettingsViaUi();
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`/workspace/${probe.workspaceId}$`));
      await page.goForward();
      await expect(page).toHaveURL(/\/settings\/general$/);
      await probe.expectCounts({ starts: 1, stops: 0 });
    });

    await test.step("playAudio keeps working after Back->Forward root remount", async () => {
      await probe.returnToWorkspaceFromSettings();
      await probe.expectSidebarItemVisible();
      await probe.openPluginSurface();
      await probe.playAudioAndExpectSuccess();
    });

    await test.step("reload followed by browser Back keeps the plugin running", async () => {
      await page.reload();
      await probe.expectCounts({ starts: 1, stops: 0 });
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`/workspace/${probe.workspaceId}$`));
      await probe.expectCounts({ starts: 1, stops: 0 });
      await probe.expectSidebarItemVisible();
    });

    await test.step("removing the host in Settings disposes the plugin immediately", async () => {
      await probe.removeHostInSettings();
      await probe.expectImmediateCounts({ starts: 1, stops: 1 });
      await probe.expectSidebarItemRemovedImmediately();
    });
  });
});
