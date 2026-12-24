import { expect, type Page } from "@playwright/test";

function accessControlSwitch(page: Page) {
  return page.getByRole("switch", { name: "Enable access control" });
}

export async function expectAccessControl(page: Page, state: "on" | "off"): Promise<void> {
  await expect(accessControlSwitch(page)).toBeChecked({ checked: state === "on" });
}

/** Closes the old relay route for good. The row that offers it goes with it. */
export async function requireInvitesOverRelay(page: Page): Promise<void> {
  const upgrade = page.getByTestId("devices-relay-upgrade-row");
  await upgrade.getByRole("button", { name: "Require invites over relay" }).click();
  await page.getByTestId("require-relay-invites-confirm").click();
  await expect(upgrade).toHaveCount(0);
}

/** The browser is on its account card, and no list of live sessions repeats it. */
export async function expectThisDeviceListedOnce(page: Page): Promise<void> {
  const account = page.getByTestId("devices-your-account-card");
  await expect(account.getByText("This device", { exact: true })).toHaveCount(1);
  await expect(page.getByTestId("devices-connected-clients-card")).toHaveCount(0);
  await expect(page.getByTestId("devices-other-connections-card")).toHaveCount(0);
}

/** A password holds access control on: the switch cannot be turned off, and its row says why. */
export async function expectAccessControlLockedByPassword(page: Page): Promise<void> {
  await expectAccessControl(page, "on");
  await expect(accessControlSwitch(page)).toBeDisabled();
  await expect(page.getByTestId("devices-access-control-row")).toContainText(
    "Always on while this host has a password",
  );
}

export async function setHostPassword(page: Page, password: string): Promise<void> {
  await page.getByTestId("devices-password-row").click();
  await page.getByTestId("daemon-password-new-input").fill(password);
  await page.getByTestId("daemon-password-confirm-input").fill(password);
  await page.getByTestId("daemon-password-submit-button").click();
  await expect(page.getByTestId("daemon-password-sheet")).toHaveCount(0);
  await expect(page.getByTestId("devices-password-row")).toContainText("Set");
}

export async function removeHostPassword(page: Page, currentPassword: string): Promise<void> {
  await page.getByTestId("devices-password-row").click();
  await page.getByRole("button", { name: "Remove password", exact: true }).click();
  await page.getByTestId("daemon-password-current-input").fill(currentPassword);
  await page.getByTestId("daemon-password-submit-button").click();
  await expect(page.getByTestId("daemon-password-sheet")).toHaveCount(0);
  await expect(page.getByTestId("devices-password-row")).toContainText("Not set");
}

export async function disableAccessControl(page: Page): Promise<void> {
  const confirmation = page.waitForEvent("dialog");
  const click = accessControlSwitch(page).click();
  const dialog = await confirmation;
  expect(dialog.message()).toContain("Disable access control?");
  await dialog.accept();
  await click;
  await expectAccessControl(page, "off");
}

export async function enableAccessControl(page: Page): Promise<void> {
  await accessControlSwitch(page).click();
  await page.getByTestId("enable-access-control-confirm").click();
  await expect(page.getByTestId("enable-access-control-sheet")).toHaveCount(0);
}
