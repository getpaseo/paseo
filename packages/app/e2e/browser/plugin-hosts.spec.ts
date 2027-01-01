import { expect } from "../support/fixtures";
import {
  FORKED_LISTING,
  LISTING,
  openForkedListing,
  test,
} from "../support/helpers/plugin-directory";
import { answerDialog } from "../support/helpers/dialog";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  confirmInstall,
  directoryRowLook,
  expectPluginDisabledEverywhere,
  expectPluginHosts,
  expectPluginStatus,
  goBackInHostsMenu,
  hostMenuRow,
  installSheet,
  openHostsMenu,
  openListingInstall,
  openPageInstall,
  openPluginLink,
  selectHostAction,
  toggleInstallHost,
} from "../support/helpers/plugins-across-hosts";
import {
  backToPlugins,
  expectPluginsOff,
  expectPluginsOn,
  expectToast,
  openPluginPage,
  openPluginsWithHosts,
  pluginPageHost,
  pluginPageName,
  pluginRow,
  selectHostPluginsAction,
  selectInstalledTab,
  selectPluginPageHostAction,
  waitForHostPlugins,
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

  await test.step("the page menu disables and enables all plugins on one host", async () => {
    await selectHostPluginsAction(page, "workstation", "Disable");
    await expectPluginsOff(page, "workstation");
    await expectPluginsOn(page, "laptop");
    await selectHostPluginsAction(page, "workstation", "Enable");
    await expectPluginsOn(page, "workstation");
  });

  await test.step("disabling it on one host leaves the other host running", async () => {
    await selectHostAction(page, workstation.serverId, "Disable");
    await expectPluginStatus(page, "Disabled on workstation");
    await openHostsMenu(page);
    await expect(hostMenuRow(page, workstation.serverId)).toContainText("Disabled");
    await expect(hostMenuRow(page, laptop.serverId)).toContainText("Enabled");
    await page.keyboard.press("Escape");
  });

  await test.step("disabling a required copy asks first and names its host", async () => {
    await selectHostAction(page, workstation.serverId, "Enable");
    await openHostsMenu(page);
    await expect(hostMenuRow(page, workstation.serverId)).toContainText("Enabled");
    await hostMenuRow(page, workstation.serverId).click();
    await page.getByRole("menuitem", { name: /^Mark required/ }).click();
    await expectToast(page, "Marked Directory example as required");

    const disable = () => selectHostAction(page, workstation.serverId, "Disable");
    expect(await answerDialog(page, "dismiss", disable)).toBe(
      "Disable Directory example?\n\nDirectory example is marked as required on workstation. " +
        "Disabling it removes that mark, so new and reopened agents can run without it.",
    );
    await openHostsMenu(page);
    await expect(hostMenuRow(page, workstation.serverId)).toContainText("Enabled");
    await page.keyboard.press("Escape");

    await answerDialog(page, "accept", disable);
    await expectPluginStatus(page, "Disabled on workstation");
  });

  await test.step("disabled on every host reads as it does with one host", async () => {
    const enabled = await directoryRowLook(page);
    await selectHostAction(page, laptop.serverId, "Disable");
    await expectPluginDisabledEverywhere(page, enabled);
    await selectHostAction(page, laptop.serverId, "Enable");
    await expectPluginStatus(page, "Disabled on workstation");
    await expect(
      pluginRow(page, "directory-example").getByText("disabled", { exact: true }),
    ).toHaveCount(0);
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

test("Browse merges the hosts' directories and installs only where a listing matches", async ({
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

  await test.step("a plugin only one host lists opens from that host and is offered there alone", async () => {
    await openForkedListing(page);
    await expect(page).toHaveURL(new RegExp(`serverId=${workstation.serverId}`));
    await openPageInstall(page, workstation);
    await expect(installSheet(page).getByTestId("plugin-install-confirm")).toHaveText(
      "Install on workstation",
    );
    await expect(
      installSheet(page).getByTestId(`plugin-install-host-${laptop.serverId}`),
    ).toContainText("Not available");
  });
});

test("Browse keeps a host's listings while it is away and opens shared ones on a connected host", async ({
  page,
  directoryHost,
  forkedDirectoryHost,
}) => {
  const laptop = { ...directoryHost, label: "laptop" };
  const workstation = { ...forkedDirectoryHost, label: "workstation" };
  const laptopConnection = await installDaemonWebSocketGate(page, { port: laptop.port });
  const workstationConnection = await installDaemonWebSocketGate(page, { port: workstation.port });
  await openPluginsWithHosts(page, [laptop, workstation]);
  const listing = (id: string) =>
    page.getByTestId(`plugin-listing-${id}`).filter({ visible: true });

  /** Opens the listing both hosts have, and returns the host whose directory it opened from. */
  const sharedListingHost = async () => {
    await listing(LISTING.id).getByText(LISTING.name, { exact: true }).click();
    await expect(pluginPageName(page)).toHaveText(LISTING.name);
    const serverId = new URL(page.url()).searchParams.get("serverId");
    await page.getByRole("button", { name: "Back to plugins", exact: true }).click();
    return serverId;
  };

  await expect(listing(FORKED_LISTING.id)).toBeVisible();
  expect(await sharedListingHost()).toBe(laptop.serverId);

  await test.step("a listing only the away host has stays", async () => {
    await workstationConnection.drop();
    await workstationConnection.waitForBlockedConnection();
    await expect(listing(FORKED_LISTING.id)).toBeVisible();
    await expect(listing(LISTING.id)).toBeVisible();
    workstationConnection.restore();
    await waitForHostPlugins(page, workstation.label);
  });

  await test.step("a listing both have opens from the connected one", async () => {
    await laptopConnection.drop();
    await laptopConnection.waitForBlockedConnection();
    await expect(listing(FORKED_LISTING.id)).toBeVisible();
    expect(await sharedListingHost()).toBe(workstation.serverId);
  });

  await test.step("the first host stands for it again once it returns", async () => {
    laptopConnection.restore();
    await waitForHostPlugins(page, laptop.label);
    expect(await sharedListingHost()).toBe(laptop.serverId);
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
