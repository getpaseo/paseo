import { expect, type Page } from "@playwright/test";
import type { ClientRequestRouteHandle, DaemonWebSocketGate } from "./daemon-websocket-gate";
import { connectAsOwner } from "./host-owner";
import { runBuiltCli, type IsolatedHostDaemon } from "./isolated-host-daemon";

function accessControlSwitch(page: Page) {
  return page.getByRole("switch", { name: "Access control" });
}

export async function expectAccessControl(page: Page, state: "on" | "off"): Promise<void> {
  await expect(accessControlSwitch(page)).toBeChecked({ checked: state === "on" });
}

/** The page opens by saying what a new device needs to connect. */
export async function expectSignInStatus(page: Page, status: string): Promise<void> {
  await expect(page.getByTestId("sign-in-status").getByText(status, { exact: true })).toBeVisible();
}

function relayInvitesButton(page: Page) {
  return page.getByRole("button", { name: "Require invites over relay" });
}

/** Closes the old relay route for good. The callout that offers it goes with it. */
export async function requireInvitesOverRelay(page: Page): Promise<void> {
  await relayInvitesButton(page).click();
  await page.getByTestId("require-relay-invites-confirm").click();
  await expectNoRelayInvitesOffer(page);
}

export async function expectNoRelayInvitesOffer(page: Page): Promise<void> {
  await expect(relayInvitesButton(page)).toHaveCount(0);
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

export async function openHostPasswordSheet(page: Page): Promise<void> {
  await page.getByTestId("devices-password-row").click();
  await expect(hostPasswordSheet(page)).toBeVisible();
}

function hostPasswordSheet(page: Page) {
  return page.getByTestId("daemon-password-sheet");
}

export async function expectHostPasswordSheetClosed(page: Page): Promise<void> {
  await expect(hostPasswordSheet(page)).toHaveCount(0);
}

/** Cancels the open step. Removing starts from the change step, so its Cancel goes back there. */
export async function cancelHostPasswordSheet(page: Page): Promise<void> {
  await hostPasswordSheet(page).getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("daemon-password-new-input")).toBeVisible();
  await hostPasswordSheet(page).getByRole("button", { name: "Cancel" }).click();
  await expectHostPasswordSheetClosed(page);
}

/** What the open sheet says the change does. */
export async function expectPasswordSheetSays(page: Page, sentence: string): Promise<void> {
  await expect(page.getByTestId("daemon-password-info")).toContainText(sentence);
}

/** The sentences are on screen without scrolling. */
export async function expectPasswordSheetOpensOnWhatItDoes(page: Page): Promise<void> {
  await expect(page.getByTestId("daemon-password-info")).toBeInViewport({ ratio: 1 });
}

export async function expectDisconnectedByPassword(page: Page, devices: string[]): Promise<void> {
  const card = page.getByTestId("daemon-password-disconnects");
  await expect(card.getByTestId(/^connected-session-/)).toHaveCount(devices.length);
  for (const device of devices) {
    await expect(card.getByText(device, { exact: true })).toBeVisible();
  }
}

async function submitHostPasswordSheet(page: Page): Promise<void> {
  await page.getByTestId("daemon-password-submit-button").click();
}

export async function submitNewHostPassword(page: Page, password: string): Promise<void> {
  await page.getByTestId("daemon-password-new-input").fill(password);
  await page.getByTestId("daemon-password-confirm-input").fill(password);
  await submitHostPasswordSheet(page);
}

/** Keeps the next password change from reaching the host until the test releases it. */
export function holdPasswordChange(gate: DaemonWebSocketGate): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) => (request.type === "daemon.auth.password.set.request" ? "hold" : null),
    "The password change is held",
  );
}

/** The password was submitted and its form is still open, waiting for the host. */
export async function expectSettingHostPassword(page: Page): Promise<void> {
  const submit = page.getByRole("button", { name: "Setting...", exact: true });
  await expect(submit).toBeVisible();
  await expect(submit).toBeDisabled();
}

export async function submitHostPasswordChange(
  page: Page,
  { current, next }: { current: string; next: string },
): Promise<void> {
  await page.getByTestId("daemon-password-current-input").fill(current);
  await submitNewHostPassword(page, next);
}

export async function expectWrongHostPassword(page: Page): Promise<void> {
  await expect(
    hostPasswordSheet(page).getByText("Host password is incorrect.", { exact: true }),
  ).toBeVisible();
}

export async function startRemovingHostPassword(page: Page): Promise<void> {
  await hostPasswordSheet(page)
    .getByRole("button", { name: "Remove password", exact: true })
    .click();
  await expect(hostPasswordSheet(page).getByText("Remove host password")).toBeVisible();
}

export async function confirmHostPasswordRemoval(page: Page, current: string): Promise<void> {
  await page.getByTestId("daemon-password-current-input").fill(current);
  await submitHostPasswordSheet(page);
}

function signInAfterRemoval(page: Page) {
  return page.getByTestId("daemon-password-after-change");
}

export async function expectSignInAfterRemoval(page: Page, status: string): Promise<void> {
  await expect(signInAfterRemoval(page).getByText(status, { exact: true })).toBeVisible();
}

export async function expectNoSignInAfterRemoval(page: Page): Promise<void> {
  await expect(signInAfterRemoval(page)).toHaveCount(0);
}

/** A host without accounts has nothing left to ask a new device for. */
export async function expectRemovalOpensHost(page: Page): Promise<void> {
  await expect(page.getByTestId("daemon-password-remove-warning")).toContainText(
    "able to connect without a password",
  );
}

export async function expectToast(page: Page, message: string): Promise<void> {
  await expect(page.getByText(message, { exact: true })).toBeVisible();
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
  await openEnableAccessControl(page);
  await page.getByTestId("enable-access-control-confirm").click();
  await expectNoEnableConfirmation(page);
}

/** `paseo access <command>`, run on the host machine while the app is open somewhere else. */
export async function changeAccessFromHostCli(
  daemon: IsolatedHostDaemon,
  command: "enable" | "disable" | "require-relay-invites",
): Promise<void> {
  await runBuiltCli(["access", command, "--home", daemon.paseoHome]);
}

/** Another of the owner's devices sets the host password, or removes it with `null`. */
export async function setHostPasswordFromAnotherDevice(
  daemon: IsolatedHostDaemon,
  password: string | null,
): Promise<void> {
  const device = await connectAsOwner(daemon, "cid_e2e_other_device");
  try {
    await device.setDaemonPassword({ password });
  } finally {
    await device.close();
  }
}

export async function expectHostPassword(page: Page, state: "On" | "Off"): Promise<void> {
  await expect(page.getByTestId("devices-password-row")).toContainText(state);
}

/** The confirmation that turns access control on, which warns that old relay links will close. */
export async function openEnableAccessControl(page: Page): Promise<void> {
  await accessControlSwitch(page).click();
  await expect(page.getByTestId("enable-access-control-sheet")).toBeVisible();
}

export async function cancelEnableAccessControl(page: Page): Promise<void> {
  await page.getByTestId("enable-access-control-cancel").click();
  await expectNoEnableConfirmation(page);
}

export async function expectNoEnableConfirmation(page: Page): Promise<void> {
  await expect(page.getByTestId("enable-access-control-sheet")).toHaveCount(0);
}

export async function expectRelayLatchWarning(page: Page): Promise<void> {
  await expect(page.getByTestId("relay-latch-warning")).toBeVisible();
}

export async function expectNoRelayLatchWarning(page: Page): Promise<void> {
  await expect(page.getByTestId("relay-latch-warning")).toHaveCount(0);
}
