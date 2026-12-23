import { expect } from "../support/fixtures";
import { test } from "../support/helpers/plugin-directory";
import {
  confirmInstall,
  expectPluginHosts,
  expectPluginStatus,
  hostMenuRow,
  installSheet,
  openHostsMenu,
  openListingInstall,
  openPluginsWithHosts,
  selectPluginsHost,
  toggleInstallHost,
} from "../support/helpers/plugins-across-hosts";
import { expectToast, selectInstalledTab } from "../support/helpers/plugin-gallery";

// Each install clones a repository on a real daemon, and these flows run several of them.
test.describe.configure({ timeout: 120_000 });

const OFFLINE_HOST = { serverId: "build-box", label: "build-box" };

test("installs, turns off, and uninstalls a plugin across hosts from All hosts", async ({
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
    await expect(hostMenuRow(page, OFFLINE_HOST.serverId)).toContainText("Offline");
    await page.getByTestId("plugin-hosts-install").click();
    await confirmInstall(page, "on workstation");
    await expectPluginHosts(page, "2 hosts");
  });

  await test.step("one host's switch leaves the other host running", async () => {
    await openHostsMenu(page);
    await hostMenuRow(page, workstation.serverId).click();
    await page.keyboard.press("Escape");
    await expectPluginStatus(page, "Off on workstation");
  });

  await test.step("uninstalling names every host it reaches", async () => {
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toContain("laptop");
      expect(dialog.message()).toContain("workstation");
      void dialog.accept();
    });
    await openHostsMenu(page);
    await page.getByTestId("plugin-hosts-uninstall").click();
    await expect(page.getByTestId("plugin-row-directory-example")).toHaveCount(0);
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
