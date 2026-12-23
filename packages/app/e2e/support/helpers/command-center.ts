import { expect, type Locator, type Page } from "@playwright/test";

export type CommandCenterTabName = "All" | "Workspaces" | "Projects" | "Archived" | "Actions";

const TAB_PLACEHOLDERS: Record<CommandCenterTabName, string> = {
  All: "Search workspaces and actions...",
  Workspaces: "Search workspaces...",
  Projects: "Search projects...",
  Archived: "Search archived...",
  Actions: "Search actions...",
};

// Opens the command center / global search palette from the sidebar and returns its panel.
export async function openCommandCenter(page: Page): Promise<Locator> {
  await page.getByTestId("sidebar-search").click();
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  return panel;
}

export async function openCommandCenterWithShortcut(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByTestId("command-center-panel")).toBeVisible();
}

/**
 * Opens the Command Center from the sidebar, filters for `title`, clicks the exact-match button,
 * and waits for the Command Center panel to close.
 */
export async function runCommand(page: Page, title: string): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  await panel.getByRole("button", { name: title, exact: true }).click();
  await expect(panel).not.toBeVisible();
}

/**
 * Opens the Command Center with its keys, so the screen beneath keeps its focus, and runs the row
 * whose title starts with `title`.
 */
export async function runCommandCenterItem(page: Page, title: string): Promise<void> {
  await openCommandCenterWithShortcut(page);
  const panel = page.getByTestId("command-center-panel");
  await panel.getByTestId("command-center-input").fill(title);
  await panel
    .getByRole("button", { name: new RegExp(`^${title}`) })
    .first()
    .click();
  await expect(panel).not.toBeVisible();
}

export async function closeCommandCenter(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-center-panel")).not.toBeVisible();
}

function commandCenterTab(panel: Locator, name: CommandCenterTabName): Locator {
  return panel.getByTestId("command-center-tabs").getByRole("button", { name, exact: true });
}

export async function focusCommandCenterTab(
  panel: Locator,
  name: CommandCenterTabName,
): Promise<void> {
  const tab = commandCenterTab(panel, name);
  await tab.focus();
  await expect(tab).toBeFocused();
}

export async function selectCommandCenterTab(
  panel: Locator,
  name: CommandCenterTabName,
): Promise<void> {
  await commandCenterTab(panel, name).click();
  await expectCommandCenterTab(panel, name);
}

/** The tab is selected and the search field asks for what that tab lists. */
export async function expectCommandCenterTab(
  panel: Locator,
  name: CommandCenterTabName,
): Promise<void> {
  await expect(commandCenterTab(panel, name)).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByTestId("command-center-input")).toHaveAttribute(
    "placeholder",
    TAB_PLACEHOLDERS[name],
  );
}

/** Exactly these tabs are offered, in this order. */
export async function expectCommandCenterTabs(
  panel: Locator,
  names: readonly CommandCenterTabName[],
): Promise<void> {
  await expect(panel.getByTestId("command-center-tabs").getByRole("button")).toHaveText([...names]);
}

export async function expectCommandCenterSublist(
  panel: Locator,
  title: string,
  placeholder: string,
): Promise<void> {
  await expect(panel.getByRole("button", { name: title, exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(panel.getByTestId("command-center-tabs")).toHaveCount(0);
  await expect(panel.getByTestId("command-center-input")).toHaveAttribute(
    "placeholder",
    placeholder,
  );
}

export async function enterCommandCenterSublist(
  panel: Locator,
  title: string,
  placeholder: string,
): Promise<void> {
  await panel.getByTestId("command-center-input").fill(title);
  const trigger = panel
    .getByTestId("command-center-results")
    .getByRole("button", { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })
    .first();
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
  await expectCommandCenterSublist(panel, title, placeholder);
}

export async function exitCommandCenterSublist(panel: Locator, title: string): Promise<void> {
  await panel.getByRole("button", { name: title, exact: true }).click();
  await expectCommandCenterTab(panel, "All");
}

export async function enterChangeThemeSublist(panel: Locator): Promise<void> {
  await enterCommandCenterSublist(panel, "Change theme", "Search themes...");
}

export async function expectCommandCenterThemeSelected(
  panel: Locator,
  themeName: string,
): Promise<void> {
  await expect(panel.getByRole("button", { name: themeName, exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
}

export async function switchThemeViaCommandCenter(
  page: Page,
  query: string,
  themeName: string,
): Promise<void> {
  const panel = await openCommandCenter(page);
  await enterChangeThemeSublist(panel);
  await panel.getByTestId("command-center-input").fill(query);
  await expect(panel.getByRole("button", { name: themeName, exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(panel).not.toBeVisible();
}

export function commandCenterSection(panel: Locator, title: string): Locator {
  return panel.getByTestId("command-center-results").getByText(title, { exact: true });
}

export function commandCenterWorkspaceRows(panel: Locator): Locator {
  return panel.locator(
    '[data-testid^="command-center-workspace-"]:not([data-testid="command-center-workspace-subtitle"]):not([data-testid="command-center-workspace-agent"])',
  );
}
