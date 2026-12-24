import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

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

export function readProviderInstanceSecrets(instanceId: string): Record<string, string> {
  const paseoHome = process.env.E2E_PASEO_HOME;
  if (!paseoHome) throw new Error("E2E_PASEO_HOME is not set");
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("node:sqlite is required");
  const db = new sqlite.DatabaseSync(path.join(paseoHome, "paseo.db"), { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT secret_key, secret_value FROM provider_instance_secrets WHERE instance_id = ?",
      )
      .all(instanceId) as Array<{ secret_key: string; secret_value: string }>;
    return Object.fromEntries(rows.map((row) => [row.secret_key, row.secret_value]));
  } finally {
    db.close();
  }
}

export async function openDuplicateSheet(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Duplicate a provider", exact: true }).click();
}

/** Picks the provider to copy, which the Name example then follows. */
export async function chooseProviderToCopy(page: Page, base: string): Promise<void> {
  const sheet = page.getByTestId("provider-instance-sheet");
  await sheet.getByRole("button", { name: /^Provider \(/ }).click();
  await page.getByTestId("combobox-desktop-container").getByText(base, { exact: true }).click();
  await expect(sheet.getByRole("textbox", { name: "Name", exact: true })).toHaveAttribute(
    "placeholder",
    `e.g. ${base} (Work)`,
  );
}

export async function createDuplicate(page: Page, input: { name: string }): Promise<void> {
  const sheet = page.getByTestId("provider-instance-sheet");
  const name = sheet.getByRole("textbox", { name: "Name", exact: true });
  await name.fill(input.name);
  await name.press("Enter");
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

export async function saveProviderText(
  page: Page,
  input: { field: string; value: string },
): Promise<void> {
  await page.getByRole("textbox", { name: input.field, exact: true }).fill(input.value);
  await page.getByRole("button", { name: `Save ${input.field}`, exact: true }).click();
}

/** Presses Copy and waits for the app to confirm, so the clipboard holds the command when read. */
export async function copySignInCommand(page: Page): Promise<string> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy sign-in command", exact: true }).click();
  await expect(page.getByText("Copied command", { exact: true })).toBeVisible();
  return page.evaluate(() => navigator.clipboard.readText());
}
