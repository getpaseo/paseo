import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { chooseProviderAction } from "./provider-header";
import { chooseProviderKind, openAddProvider, type AddProviderEntry } from "./settings";

const ACP_ECHO = path.resolve(
  __dirname,
  "../../../../server/src/server/daemon-e2e/acp-echo-fixture.cjs",
);

export interface EchoAgentCommand {
  /** As the user would type it, with each argument quoted. */
  typed: string;
  argv: string[];
}

/** The command of a local ACP agent that echoes each prompt and records its runs in `runLog`. */
export function echoAgentCommand(runLog: string): EchoAgentCommand {
  const argv = [process.execPath, ACP_ECHO, runLog];
  return { typed: argv.map((argument) => `"${argument}"`).join(" "), argv };
}

/** Add provider, then the custom command kind. */
export async function openCustomCommand(page: Page, entry: AddProviderEntry): Promise<void> {
  await openAddProvider(page, entry);
  await chooseProviderKind(page, "Custom command");
  await expect(page.getByTestId("custom-command-form")).toBeVisible();
}

export async function fillCustomCommand(
  page: Page,
  input: { name?: string; command: string },
): Promise<void> {
  const form = page.getByTestId("custom-command-form");
  if (input.name !== undefined) {
    await form.getByRole("textbox", { name: "Name", exact: true }).fill(input.name);
  }
  await launchCommandField(form).fill(input.command);
}

export function createCustomCommandButton(page: Page): Locator {
  return page.getByTestId("custom-command-create");
}

export async function expectProviderPage(page: Page, name: string): Promise<void> {
  await expect(page.getByTestId("provider-detail-title")).toHaveText(name, { timeout: 30_000 });
}

/** The providers the list shows, in order. */
export async function readListedProviders(page: Page): Promise<string[]> {
  const rows = page.getByTestId("provider-list").getByTestId(/^provider-row-(?!menu-)/);
  return rows.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-testid")!.replace("provider-row-", "")),
  );
}

export function launchCommandField(surface: Locator): Locator {
  return surface.getByRole("textbox", { name: "Launch command", exact: true });
}

/** The command of the echo agent, as the open page's Advanced section writes it. */
export function shownCommand(page: Page): Locator {
  return page.getByTestId("provider-advanced").getByText("acp-echo-fixture.cjs");
}

export function editCommandSheet(page: Page): Locator {
  return page.getByTestId("provider-command-sheet");
}

/** Edit command, from the menu in the open provider's header. */
export async function openEditCommand(page: Page): Promise<Locator> {
  await chooseProviderAction(page, "Edit command");
  const sheet = editCommandSheet(page);
  await expect(launchCommandField(sheet)).toBeVisible();
  return sheet;
}

export function saveCommandButton(page: Page): Locator {
  return page.getByTestId("provider-command-save");
}

export function cancelCommandButton(page: Page): Locator {
  return page.getByTestId("provider-command-cancel");
}

export async function cancelEditCommand(page: Page): Promise<void> {
  await cancelCommandButton(page).click();
  await expect(editCommandSheet(page)).toHaveCount(0);
}
