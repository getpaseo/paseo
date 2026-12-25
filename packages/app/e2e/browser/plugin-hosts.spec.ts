import { expect } from "../support/fixtures";
import { openListingPage, test } from "../support/helpers/plugin-directory";
import {
  confirmInstall,
  expectPluginHosts,
  expectPluginStatus,
  goBackInHostsMenu,
  hostMenuRow,
  installSheet,
  openHostsMenu,
  openListingInstall,
  openPageInstall,
  openPluginLink,
  openPluginsWithHosts,
  selectHostAction,
  selectPluginsHost,
  toggleInstallHost,
} from "../support/helpers/plugins-across-hosts";
import {
  backToPlugins,
  expectToast,
  openPluginPage,
  pluginPageHost,
  selectInstalledTab,
  selectPluginPageHostAction,
} from "../support/helpers/plugin-gallery";

// Each install clones a repository on a real daemon, and these flows run several of them.
test.describe.configure({ timeout: 120_000 });

const OFFLINE_HOST = { serverId: "build-box", label: "build-box" };

test("installs, disables, and uninstalls a plugin on each host from its row", async ({
  page,
  directoryHost,
  otherDirectoryHost,
}) => {
  const laptop = { ...directoryHost, label: "laptop" };
  const workstation = { ...otherDirectoryHost, label: "workstation" };
  await openPluginsWithHosts(page, [laptop, workstation, OFFLINE_HOST]);

  await test.step("the sheet starts on every connected host and offers no offline one", async () => {
    await expect(page.getByTestId("plugin-host-filter")).toHaveText("All hosts");
    await openListingInstall(page);
    await expect(installSheet(page)).toContainText("Runs with your access on 2 hosts");
    await expect(
      installSheet(page).getByTestId(`plugin-install-host-${OFFLINE_HOST.serverId}`),
    ).toContainText("Offline");
    await toggleInstallHost(page, workstation.serverId);
    await expect(installSheet(page)).toContainText("Runs with your access on laptop");
    await confirmInstall(page, "on laptop");
    await expectPluginHosts(page, "1 of 2 hosts");
  });

  await test.step("the remaining host installs from the row's menu", async () => {
    await selectInstalledTab(page);
    await openHostsMenu(page);
    await expect(hostMenuRow(page, laptop.serverId)).toContainText("Enabled");
    await expect(hostMenuRow(page, workstation.serverId)).toContainText("Not installed");
    await expect(hostMenuRow(page, OFFLINE_HOST.serverId)).toContainText("Offline");
    await hostMenuRow(page, workstation.serverId).click();
    await confirmInstall(page, "on workstation");
    await expectPluginHosts(page, "2 hosts");
  });

  await test.step("disabling it on one host leaves the other host running", async () => {
    await selectHostAction(page, workstation.serverId, "Disable");
    await expectPluginStatus(page, "Disabled on workstation");
    await openHostsMenu(page);
    await expect(hostMenuRow(page, workstation.serverId)).toContainText("Disabled");
    await expect(hostMenuRow(page, laptop.serverId)).toContainText("Enabled");
    await page.keyboard.press("Escape");
  });

  await test.step("uninstalling from one host names only that host", async () => {
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toContain("workstation");
      expect(dialog.message()).not.toContain("laptop");
      void dialog.accept();
    });
    await selectHostAction(page, workstation.serverId, "Uninstall");
    await expectPluginHosts(page, "1 of 2 hosts");
  });

  await test.step("the plugin's page has a row for each host with its own controls", async () => {
    await openPluginPage(page, "Directory example", "directory-example");
    await expect(page.getByTestId("plugin-page-hosts")).toContainText("build-box is offline");
    await expect(pluginPageHost(page, workstation.serverId)).toContainText("Not installed");
    await openPageInstall(page, workstation);
    await confirmInstall(page, "on workstation");
    await expect(pluginPageHost(page, workstation.serverId)).toContainText("Enabled", {
      timeout: 60_000,
    });
    await selectPluginPageHostAction(page, laptop.serverId, "Disable");
    await expect(pluginPageHost(page, laptop.serverId)).toContainText("Disabled");
    await expect(pluginPageHost(page, workstation.serverId)).toContainText("Enabled");
  });

  await test.step("a link to the plugin on one host shows it on every host", async () => {
    await openPluginLink(page, workstation.serverId);
    await expect(pluginPageHost(page, laptop.serverId)).toContainText("Disabled");
    page.once("dialog", (dialog) => dialog.accept());
    await selectPluginPageHostAction(page, workstation.serverId, "Uninstall");
    await expect(pluginPageHost(page, workstation.serverId)).toContainText("Not installed");
    await expect(pluginPageHost(page, laptop.serverId)).toContainText("Disabled");
    await backToPlugins(page, "directory-example");
  });

  await test.step("on a phone a host opens its actions in the same sheet, with a way back", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openHostsMenu(page);
    await hostMenuRow(page, laptop.serverId).click();
    await expect(page.getByRole("menuitem", { name: "Uninstall", exact: true })).toBeVisible();
    await goBackInHostsMenu(page);
    await expect(hostMenuRow(page, workstation.serverId)).toContainText("Not installed");
  });
});

test("one host's plugins offer what the other hosts have, and an offline host leads back", async ({
  page,
  directoryHost,
  otherDirectoryHost,
}) => {
  const laptop = { ...directoryHost, label: "laptop" };
  const workstation = { ...otherDirectoryHost, label: "workstation" };
  await openPluginsWithHosts(page, [laptop, workstation, OFFLINE_HOST]);

  await selectPluginsHost(page, laptop.serverId);
  await openListingInstall(page);
  await confirmInstall(page, "on laptop");
  await expect(
    page.getByTestId("plugin-uninstall-acme/directory-example").filter({ visible: true }),
  ).toBeVisible({ timeout: 60_000 });

  await selectPluginsHost(page, workstation.serverId);
  await selectInstalledTab(page);
  const otherHosts = page.getByTestId("plugin-other-hosts");
  await expect(otherHosts).toContainText("Acme · laptop");
  await otherHosts.getByRole("button", { name: "Install Directory example" }).click();
  await confirmInstall(page, "on workstation");
  await expectToast(page, "Directory example installed on workstation");
  await expect(otherHosts).toHaveCount(0);

  await selectPluginsHost(page, OFFLINE_HOST.serverId);
  await expect(page.getByTestId("plugin-host-offline")).toContainText("build-box is offline");
  await page.getByTestId("plugin-show-all-hosts").click();
  await expectPluginHosts(page, "2 hosts");
});

test("an install only reaches the hosts whose directory lists the plugin shown", async ({
  page,
  directoryHost,
  forkedDirectoryHost,
}) => {
  const laptop = { ...directoryHost, label: "laptop" };
  const workstation = { ...forkedDirectoryHost, label: "workstation" };
  await openPluginsWithHosts(page, [laptop, workstation]);

  await openListingInstall(page);
  await expect(
    installSheet(page).getByTestId(`plugin-install-host-${workstation.serverId}`),
  ).toContainText("Directory differs");
  await confirmInstall(page, "on laptop");
  await expectPluginHosts(page, "1 of 2 hosts");

  await test.step("opened from the other host's directory, it installs there as listed", async () => {
    await selectPluginsHost(page, workstation.serverId);
    await openListingPage(page);
    await openPageInstall(page, workstation);
    await expect(installSheet(page).getByTestId("plugin-install-confirm")).toHaveText(
      "Install on workstation",
    );
  });
});

test("the install sheet shows what the directory has now, not what was browsed", async ({
  page,
  directoryHost,
  pluginRegistry,
}) => {
  await openPluginsWithHosts(page, [{ ...directoryHost, label: "laptop" }]);
  await openListingInstall(page);
  await expect(installSheet(page).getByTestId("plugin-install-confirm")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(installSheet(page)).toHaveCount(0);

  pluginRegistry.publish("f".repeat(40));
  await openListingInstall(page);
  await expect(installSheet(page)).toContainText("fffffff");
});
