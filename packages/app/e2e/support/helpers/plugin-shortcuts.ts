import { expect, type Locator, type Page } from "@playwright/test";
import { gotoAppShell } from "./app";
import { openCommandCenter } from "./command-center";
import { addConnectedHostAndReload } from "./hosts";
import { startIsolatedHostDaemon } from "./isolated-host-daemon";
import { seedMockAgentWorkspace, openAgentRoute } from "./mock-agent";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { copyPluginExample } from "./plugin-fixture";
import { getServerId } from "./server-id";
import { selectWorkspaceInSidebar } from "./sidebar";

export const SHORTCUTS_PLUGIN = "shortcuts";
export const SHORTCUTS_PLUGIN_NAME = "Shortcut examples";

/**
 * Installs `plugin-examples/shortcuts` on the worker's daemon, opens a workspace with an agent and
 * allows the plugin to run. The page stays on that workspace.
 */
export async function installShortcutsExample(page: Page) {
  const example = await copyPluginExample("shortcuts");
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-shortcuts-",
    title: "Shortcuts agent",
  });
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  async function close() {
    await client.removePlugin(SHORTCUTS_PLUGIN).catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    await client.close();
    await workspace.cleanup();
    await example.cleanup();
  }
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(example.directory);
    await page.setViewportSize({ width: 1600, height: 900 });
    await openAgentRoute(page, workspace);
    await approveClientPluginsInUi(page, [SHORTCUTS_PLUGIN]);
    // Shortcut badges show once a hardware keyboard has been seen.
    await page.keyboard.press("Shift");
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    /** Opens the seeded workspace from the sidebar. */
    openWorkspace: () => selectWorkspaceInSidebar(page, workspace.workspaceId),
  };
}

export function decisionList(page: Page, title: string): Locator {
  return page.getByText(new RegExp(`^${title} selection: `)).filter({ visible: true });
}

export async function expectSelection(page: Page, list: string, decision: string): Promise<void> {
  await expect(decisionList(page, list)).toHaveText(`${list} selection: ${decision}`);
}

export async function expectInboxOpen(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/plugin\/shortcuts\/surface\/inbox/);
  await expect(decisionList(page, "Open")).toBeVisible();
}

/** Makes a list on the Inbox the active one by pressing its title. */
export async function activateList(page: Page, list: string): Promise<void> {
  await page.getByRole("button", { name: list, exact: true }).click();
  await expect(page.getByText(`${list} (active)`, { exact: true })).toBeVisible();
}

export function searchField(page: Page): Locator {
  return page.getByRole("textbox", { name: "Search decisions" });
}

export async function openHelpDialog(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "How to decide", exact: true }).click();
  const dialog = page.getByRole("dialog").filter({ hasText: "How to decide" });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function closeDialogWithEscape(page: Page, dialog: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

export async function openRecentDecisions(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Recent decisions", exact: true }).click();
  await expect(decisionList(page, "Recent")).toBeVisible();
}

export async function closeRecentDecisions(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(decisionList(page, "Recent")).toBeHidden();
}

/** The Command Center row for `title`, searched for and left open. */
export async function findCommandCenterRow(page: Page, title: string): Promise<Locator> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  const row = panel.getByRole("button", { name: new RegExp(`^${title}`) });
  await expect(row).toBeVisible();
  return row;
}

export function decisionPanel(page: Page, decision: string): Locator {
  return page
    .getByTestId(/^workspace-pane-/)
    .filter({ has: page.getByText(decision, { exact: true }) })
    .filter({ visible: true });
}

export async function expectSubmitted(page: Page, decision: string, submitted: boolean) {
  const status = decisionPanel(page, decision).getByText(
    submitted ? `Submitted: ${decision}` : "Not submitted",
    { exact: true },
  );
  await expect(status).toBeVisible();
}

/** Focuses the pane that shows `decision` by clicking its submit status. */
export async function focusDecisionPane(page: Page, decision: string): Promise<void> {
  await decisionPanel(page, decision)
    .getByText(/^(Not submitted|Submitted: .*)$/)
    .click();
}

/**
 * Installs `plugin-examples/shortcuts` on the worker's daemon ("Primary") and on a second daemon
 * ("Secondary"), connects the app to both and allows the plugin on each.
 */
export async function installShortcutsExampleOnTwoHosts(page: Page) {
  const example = await copyPluginExample("shortcuts");
  const primary = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const secondary = await startIsolatedHostDaemon("plugin-shortcuts-secondary");
  const remote = await connectNewWorkspaceDaemonClient({
    port: secondary.port,
    ownProjects: false,
  });
  const previous = await primary.getDaemonConfig();
  async function close() {
    await remote.close().catch(() => undefined);
    await secondary.close();
    await primary.removePlugin(SHORTCUTS_PLUGIN).catch(() => undefined);
    await primary.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    await primary.close();
    await example.cleanup();
  }
  try {
    for (const client of [primary, remote]) {
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(example.directory);
    }
    await gotoAppShell(page);
    await addConnectedHostAndReload(page, {
      serverId: secondary.serverId,
      label: "Secondary",
      port: secondary.port,
      primaryLabel: "Primary",
    });
    // One prompt per host.
    await approveClientPluginsInUi(page, [SHORTCUTS_PLUGIN, SHORTCUTS_PLUGIN]);
    await page.keyboard.press("Shift");
  } catch (error) {
    await close();
    throw error;
  }
  return {
    primaryServerId: getServerId(),
    secondaryServerId: secondary.serverId,
    close,
    async disconnectSecondary() {
      await secondary.close();
    },
  };
}

export async function expectInboxOpenOn(page: Page, serverId: string): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/h/${serverId}/plugin/shortcuts/surface/inbox`));
  await expect(decisionList(page, "Open")).toBeVisible();
}

/** Picks the host the open plugin screen shows, with the host filter in its header. */
export async function showScreenOnHost(page: Page, label: string): Promise<void> {
  await page.getByRole("button", { name: /^Filter: / }).click();
  await page.getByRole("option", { name: new RegExp(`^${label}`) }).click();
}
