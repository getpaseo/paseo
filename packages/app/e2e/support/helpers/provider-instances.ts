import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { chooseProviderKind, openAddProvider, type AddProviderEntry } from "./settings";

/** A provider entry as the daemon wrote it to config.json. */
export async function readConfiguredProvider(providerId: string): Promise<unknown> {
  const config = JSON.parse(await readHomeFile("config.json"));
  return config.agents?.providers?.[providerId];
}

export async function readHomeFile(name: string): Promise<string> {
  const paseoHome = process.env.E2E_PASEO_HOME;
  if (!paseoHome) throw new Error("E2E_PASEO_HOME is not set");
  return readFile(path.join(paseoHome, name), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

/** Add provider, then the duplicate kind. */
export async function openDuplicateProvider(page: Page, entry: AddProviderEntry): Promise<void> {
  await openAddProvider(page, entry);
  await chooseProviderKind(page, "Duplicate one of your providers");
  await expect(page.getByTestId("duplicate-provider-form")).toBeVisible();
}

/** Picks the provider to copy, which the Name example then follows. */
export async function chooseProviderToCopy(page: Page, base: string): Promise<void> {
  const form = page.getByTestId("duplicate-provider-form");
  await form.getByRole("button", { name: /^Provider \(/ }).click();
  await page.getByTestId("combobox-desktop-container").getByText(base, { exact: true }).click();
  await expect(form.getByRole("textbox", { name: "Name", exact: true })).toHaveAttribute(
    "placeholder",
    `e.g. ${base} (Work)`,
  );
}

/** Names the copy and sends the form, wherever the new provider opens afterwards. */
export async function submitDuplicate(page: Page, input: { name: string }): Promise<void> {
  const form = page.getByTestId("duplicate-provider-form");
  const name = form.getByRole("textbox", { name: "Name", exact: true });
  await name.fill(input.name);
  await name.press("Enter");
}

export async function createDuplicate(page: Page, input: { name: string }): Promise<void> {
  await submitDuplicate(page, input);
  await expect(page.getByTestId("provider-detail-title")).toHaveText(input.name, {
    timeout: 30_000,
  });
}

export async function chooseProviderSetting(
  page: Page,
  input: { field: string; current: string; next: string },
): Promise<void> {
  await page.getByRole("button", { name: `${input.field}: ${input.current}`, exact: true }).click();
  await page.getByText(input.next, { exact: true }).click();
  await expect(
    page.getByRole("button", { name: `${input.field}: ${input.next}`, exact: true }),
  ).toBeVisible({ timeout: 30_000 });
}

export async function saveProviderSettings(page: Page): Promise<void> {
  const save = page.getByTestId("provider-settings-save");
  await expect(save).toBeEnabled({ timeout: 10_000 });
  await save.click();
  await expect(save).toBeDisabled({ timeout: 30_000 });
}

export async function saveProviderText(
  page: Page,
  input: { field: string; value: string },
): Promise<void> {
  await page.getByRole("textbox", { name: input.field, exact: true }).fill(input.value);
  await saveProviderSettings(page);
}

/** Presses Copy and waits for the app to confirm, so the clipboard holds the command when read. */
export async function copySignInCommand(page: Page): Promise<string> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy sign-in command", exact: true }).click();
  await expect(page.getByText("Copied command", { exact: true })).toBeVisible();
  return page.evaluate(() => navigator.clipboard.readText());
}

interface Variable {
  name: string;
  value: string;
}

/** Fills the open variable sheet, saves it and waits for it to close. */
async function saveVariable(page: Page, variable: Variable): Promise<void> {
  const dialog = page.getByRole("dialog");
  const name = dialog.getByRole("textbox", { name: "Name", exact: true });
  await name.fill(variable.name);
  await dialog.getByRole("textbox", { name: "Value", exact: true }).fill(variable.value);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(name).toHaveCount(0);
}

export async function addVariable(page: Page, variable: Variable): Promise<void> {
  await page.getByRole("button", { name: "Add variable", exact: true }).click();
  await saveVariable(page, variable);
}

async function chooseVariableAction(page: Page, name: string, action: string): Promise<void> {
  await page.getByRole("button", { name: `${name} actions`, exact: true }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

export async function editVariable(page: Page, name: string, next: Variable): Promise<void> {
  await chooseVariableAction(page, name, "Edit");
  await saveVariable(page, next);
}

export async function removeVariable(page: Page, name: string): Promise<void> {
  page.once("dialog", (dialog) => {
    void (dialog.message().includes(name) ? dialog.accept() : dialog.dismiss());
  });
  await chooseVariableAction(page, name, "Remove");
  await expectNoVariable(page, name);
}

export async function expectVariable(page: Page, variable: Variable): Promise<void> {
  const row = page.getByTestId(`provider-variable-row-${variable.name}`);
  await expect(row.getByText(variable.name, { exact: true })).toBeVisible();
  await expect(row.getByText(variable.value, { exact: true })).toBeVisible();
}

export async function expectNoVariable(page: Page, name: string): Promise<void> {
  await expect(page.getByTestId(`provider-variable-row-${name}`)).toHaveCount(0);
}
