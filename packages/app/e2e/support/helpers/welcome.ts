import { expect, type Page } from "../fixtures";

const COPY = "Copy";

function steps(page: Page, method: "npm" | "docker" | "desktop") {
  return page.getByTestId(`welcome-install-steps-${method}`);
}

export async function chooseInstallMethod(
  page: Page,
  label: "npm" | "Docker" | "Desktop",
): Promise<void> {
  await page.getByRole("button", { name: label, exact: true }).click();
}

export async function expectInstallSteps(
  page: Page,
  method: "npm" | "docker" | "desktop",
  texts: string[],
): Promise<void> {
  for (const text of texts) {
    await expect(steps(page, method).getByText(text, { exact: true })).toBeVisible();
  }
}

/** Copies the numbered step's command and returns what landed on the clipboard. */
export async function copyInstallCommand(
  page: Page,
  method: "npm" | "docker",
  step: number,
): Promise<string> {
  await page
    .getByTestId(`welcome-install-${method}-${step}`)
    .getByRole("button", { name: COPY, exact: true })
    .click();
  return page.evaluate(() => navigator.clipboard.readText());
}

/** Clicks a link that leaves the app and returns where it went, without reaching the network. */
export async function followExternalLink(page: Page, name: string | RegExp): Promise<string> {
  await page
    .context()
    .route("https://paseo.sh/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<title>Paseo</title>" }),
    );
  const popup = page.waitForEvent("popup");
  await page.getByRole("link", { name }).click();
  const opened = await popup;
  const url = opened.url();
  await opened.close();
  return url;
}

export async function expectConnectButtons(page: Page, names: string[]): Promise<void> {
  for (const name of names) {
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  }
}

export async function openConnection(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name, exact: true }).click();
}

/** Dismisses the open connection form, back to Welcome. */
export async function closeConnection(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}
