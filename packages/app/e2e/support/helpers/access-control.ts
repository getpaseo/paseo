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

/** The app saves the password and reconnects with it. What follows belongs on that connection. */
function reconnected(page: Page): Promise<void> {
  return new Promise((resolve) => {
    page.on("websocket", (socket) => {
      socket.on("framereceived", ({ payload }) => {
        if (String(payload).includes('"server_info"')) resolve();
      });
    });
  });
}

export async function setHostPassword(page: Page, password: string): Promise<void> {
  const onNewConnection = reconnected(page);
  await page.getByTestId("devices-password-row").click();
  await page.getByTestId("daemon-password-new-input").fill(password);
  await page.getByTestId("daemon-password-confirm-input").fill(password);
  await page.getByTestId("daemon-password-submit-button").click();
  await expect(page.getByTestId("daemon-password-sheet")).toHaveCount(0);
  await onNewConnection;
  await expect(page.getByTestId("devices-password-row")).toContainText("Set");
}

/** A password keeps access control on, so turning it off takes the password with it. */
export async function disableAccessControlRemovingPassword(
  page: Page,
  currentPassword: string,
): Promise<void> {
  await accessControlSwitch(page).click();
  const sheet = page.getByTestId("daemon-password-sheet");
  await expect(sheet).toContainText("the host password will be removed");
  await page.getByTestId("daemon-password-current-input").fill(currentPassword);
  await sheet.getByRole("button", { name: "Disable & remove password" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("devices-password-row")).toContainText("Not set");
}

export async function enableAccessControl(page: Page): Promise<void> {
  await accessControlSwitch(page).click();
  await page.getByTestId("enable-access-control-confirm").click();
  await expect(page.getByTestId("enable-access-control-sheet")).toHaveCount(0);
}
