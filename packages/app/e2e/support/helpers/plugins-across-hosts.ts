import { expect, type Page } from "@playwright/test";
import { keepStorageOnNextLoad } from "./hosts";
import { LISTING } from "./plugin-directory";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginPageHost, pluginPageRoute, pluginRow } from "./plugin-gallery";

/** Plugins on several hosts: which hosts have a plugin, and acting on some or all of them. */

const PLUGIN_ID = "directory-example";

/** Follows a link to the plugin on one host, keeping the hosts configured. */
export async function openPluginLink(page: Page, serverId: string): Promise<void> {
  await keepStorageOnNextLoad(page);
  await page.goto(pluginPageRoute(PLUGIN_ID, serverId));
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

/** The name's and description's colors on the row, to tell which of them a change repaints. */
export async function pluginRowColors(page: Page): Promise<{ name: string; description: string }> {
  const color = (text: string) =>
    pluginRow(page, PLUGIN_ID)
      .getByText(text, { exact: true })
      .evaluate((node) => getComputedStyle(node).color);
  return { name: await color(LISTING.name), description: await color(LISTING.description) };
}

/** The badge and muted name say it, so no line repeats it or names hosts. */
export async function expectPluginDisabledEverywhere(
  page: Page,
  enabled: { name: string; description: string },
): Promise<void> {
  const row = pluginRow(page, PLUGIN_ID);
  await expect(row.getByText("disabled", { exact: true })).toBeVisible();
  await expect(row).not.toContainText("Disabled");
  const disabled = await pluginRowColors(page);
  expect(disabled.name).not.toBe(enabled.name);
  expect(disabled.description).toBe(enabled.description);
}

export async function expectPluginStatus(page: Page, status: string): Promise<void> {
  await expect(pluginRow(page, PLUGIN_ID)).toContainText(status);
}
