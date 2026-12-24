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

/** With a password set, the switch names it as a way in besides an invite. */
export async function expectPasswordNamedAsWayIn(page: Page): Promise<void> {
  await expect(page.getByTestId("devices-access-control-row")).toContainText(
    "Invited accounts and anyone with the password can connect",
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

/** With a password set, the app turns access control off by removing the password first. */
export async function disableAccessControlRemovingPassword(
  page: Page,
  currentPassword: string,
): Promise<void> {
  await accessControlSwitch(page).click();
  const sheet = page.getByTestId("daemon-password-sheet");
  await expect(sheet).toContainText("the host password will be removed");
  await page.getByTestId("daemon-password-current-input").fill(currentPassword);
  await sheet.getByRole("button", { name: "Disable", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("devices-password-row")).toContainText("Not set");
}

export async function enableAccessControl(page: Page): Promise<void> {
  await accessControlSwitch(page).click();
  await page.getByTestId("enable-access-control-confirm").click();
  await expect(page.getByTestId("enable-access-control-sheet")).toHaveCount(0);
}
