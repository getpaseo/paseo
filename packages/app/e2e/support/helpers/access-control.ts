import { expect, type Page, type WebSocket } from "@playwright/test";
import { parseWsJsonFrame } from "./ws-frames";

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

interface ServerInfoFrame {
  message?: { payload?: { status?: unknown } };
}

/**
 * The app saves a new password and reconnects with it. What follows belongs on that connection, so
 * this resolves once the host on `port` has greeted a new one.
 */
function reconnected(page: Page, port: number): Promise<void> {
  return new Promise((resolve) => {
    function watch(socket: WebSocket) {
      if (!socket.url().includes(`:${port}`)) return;
      socket.on("framereceived", ({ payload }) => {
        const frame = parseWsJsonFrame<ServerInfoFrame>(payload);
        if (frame?.message?.payload?.status !== "server_info") return;
        page.off("websocket", watch);
        resolve();
      });
    }
    page.on("websocket", watch);
  });
}

export async function setHostPassword(
  page: Page,
  daemon: { port: number },
  password: string,
): Promise<void> {
  const onNewConnection = reconnected(page, daemon.port);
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
  await sheet.getByRole("button", { name: "Disable", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("devices-password-row")).toContainText("Not set");
}

export async function enableAccessControl(page: Page): Promise<void> {
  await accessControlSwitch(page).click();
  await page.getByTestId("enable-access-control-confirm").click();
  await expect(page.getByTestId("enable-access-control-sheet")).toHaveCount(0);
}
