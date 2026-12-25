import { expect, type Page } from "@playwright/test";
import { ALL_HOSTS_OPTION_ID } from "@/components/hosts/host-picker-constants";
import { gotoAppShell } from "./app";
import { keepStorageOnNextLoad, replaceHostsAndReload } from "./hosts";
import { LISTING } from "./plugin-directory";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { openPlugins, pluginPageHost, pluginPageRoute, pluginRow } from "./plugin-gallery";

/** Plugins on several hosts: which hosts have a plugin, and acting on some or all of them. */

const PLUGIN_ID = "directory-example";

/** Opens Plugins from the sidebar with only these hosts configured. */
export async function openPluginsWithHosts(
  page: Page,
  hosts: Array<{ serverId: string; label: string; port?: number }>,
): Promise<void> {
  await gotoAppShell(page);
  await replaceHostsAndReload(page, hosts);
  await openPlugins(page);
}

/** Follows a link to the plugin on one host, keeping the hosts configured. */
export async function openPluginLink(page: Page, serverId: string): Promise<void> {
  await keepStorageOnNextLoad(page);
  await page.goto(pluginPageRoute(PLUGIN_ID, serverId));
}

export async function selectPluginsHost(page: Page, serverId: string | null): Promise<void> {
  await page.getByTestId("plugin-host-filter").click();
  await page
    .getByTestId(`plugin-host-filter-${serverId ?? ALL_HOSTS_OPTION_ID}`)
    .filter({ visible: true })
    .click();
}

export function installSheet(page: Page) {
  return page.getByTestId("plugin-install-sheet");
}

export async function openListingInstall(page: Page): Promise<void> {
  await page.getByTestId(`plugin-install-${LISTING.id}`).filter({ visible: true }).click();
  await expect(installSheet(page)).toBeVisible();
}

/** Opens the install sheet from one host's row on the plugin's page. */
export async function openPageInstall(
  page: Page,
  host: { serverId: string; label: string },
): Promise<void> {
  await pluginPageHost(page, host.serverId)
    .getByRole("button", { name: `Install ${host.label}` })
    .click();
  await expect(installSheet(page)).toBeVisible();
}

export async function toggleInstallHost(page: Page, serverId: string): Promise<void> {
  await installSheet(page).getByTestId(`plugin-install-host-${serverId}`).click();
}

/** Confirms the open sheet once its button names `where`, and allows the app code of each host. */
export async function confirmInstall(page: Page, where: string, hostCount = 1): Promise<void> {
  const confirm = installSheet(page).getByTestId("plugin-install-confirm");
  await expect(confirm).toHaveText(`Install ${where}`);
  await confirm.click();
  await approveClientPluginsInUi(page, Array<string>(hostCount).fill(PLUGIN_ID));
}

function hostsPill(page: Page) {
  return page.getByTestId(`plugin-hosts-${PLUGIN_ID}`).filter({ visible: true });
}

export async function expectPluginHosts(page: Page, coverage: string): Promise<void> {
  await expect(hostsPill(page)).toHaveText(coverage, { timeout: 60_000 });
}

export async function openHostsMenu(page: Page): Promise<void> {
  await hostsPill(page).click();
}

/** On a phone, returns from one host's actions to the list of hosts. */
export async function goBackInHostsMenu(page: Page): Promise<void> {
  const sheet = page.getByTestId("plugin-hosts-menu-content");
  await sheet.getByRole("button", { name: "Back", exact: true }).click();
}

export function hostMenuRow(page: Page, serverId: string) {
  return page.getByTestId(`plugin-host-${serverId}`);
}

/** Opens one host's actions from its row and picks one. */
export async function selectHostAction(
  page: Page,
  serverId: string,
  action: "Disable" | "Enable" | "Reload" | "Uninstall",
): Promise<void> {
  await openHostsMenu(page);
  await hostMenuRow(page, serverId).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

export async function expectPluginStatus(page: Page, status: string): Promise<void> {
  await expect(pluginRow(page, PLUGIN_ID)).toContainText(status);
}
