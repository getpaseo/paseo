import { createMemoryDeviceKeyStore } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/access";
import { expect, type Locator, type Page } from "@playwright/test";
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

export async function openRequireRelayInvites(page: Page): Promise<void> {
  await relayInvitesButton(page).click();
  await expect(accessControlSheet(page, "Require invites over relay")).toBeVisible();
}

/** Closes the old relay route for good. The callout that offers it goes with it. */
export async function confirmRequireRelayInvites(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Require invites", exact: true }).click();
  await expectNoAccessControlSheet(page);
  await expectNoRelayInvitesOffer(page);
}

export async function expectRelayInvitesOffer(page: Page): Promise<void> {
  await expect(relayInvitesButton(page)).toBeVisible();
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

/** The list of live connections of a host where no account has a saved device. */
export async function expectConnection(page: Page, name: string): Promise<void> {
  const card = page.getByTestId("devices-connected-clients-card");
  await expect(card.getByText(name, { exact: true })).toBeVisible();
}

export async function expectNoConnection(page: Page, name: string): Promise<void> {
  const card = page.getByTestId("devices-connected-clients-card");
  await expect(card).toBeVisible();
  await expect(card.getByText(name, { exact: true })).toHaveCount(0);
}

/** The page lists this one, and leaves out command line and MCP connections. */
export async function expectOnlyOtherConnection(page: Page, name: string): Promise<void> {
  const card = page.getByTestId("devices-other-connections-card");
  await expect(card.getByText(name, { exact: true })).toBeVisible();
  await expect(card.getByText(/^(CLI|MCP)$/)).toHaveCount(0);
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
  await expectConnectionsListed(page.getByTestId("daemon-password-disconnects"), devices);
}

async function expectConnectionsListed(card: Locator, names: string[]): Promise<void> {
  await expect(card.getByTestId(/^connected-session-/)).toHaveCount(names.length);
  for (const name of names) {
    await expect(card.getByText(name, { exact: true })).toBeVisible();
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

/** Submits a password change, drops the host mid-save, verifies the footer error, and retries after reconnect. */
export async function changeHostPasswordAcrossDisconnect(
  page: Page,
  gate: DaemonWebSocketGate,
  passwords: { current: string; next: string },
): Promise<void> {
  const held = holdPasswordChange(gate);
  try {
    await submitHostPasswordChange(page, passwords);
    await held.waitForHeldRequest();
    await gate.drop();
    await expectSheetLostConnection(page, "daemon-password");
  } finally {
    held.remove();
  }
  gate.restore();
  await expectDevicesPageOnline(page);
  await page.getByTestId("daemon-password-submit-button").click();
  await expectHostPasswordSheetClosed(page);
  await expectToast(page, "Host password changed");
}

/** Holds the next invite creation request until the test releases or drops it. */
export function holdInviteCreate(gate: DaemonWebSocketGate): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) => (request.type === "access.invitation.create.request" ? "hold" : null),
    "The invite creation is held",
  );
}

/** Holds the host status read that refreshes invite addresses after reconnect. */
export function holdInviteRefresh(gate: DaemonWebSocketGate): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) => (request.type === "daemon.get_status.request" ? "hold" : null),
    "The invite refresh is held",
  );
}

/** Holds the next profile name save until the test releases or drops it. */
export function holdProfileUpdate(gate: DaemonWebSocketGate): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) => (request.type === "access.account.update.request" ? "hold" : null),
    "The profile update is held",
  );
}

/** Holds the access status read that confirms who is signed in after reconnect. */
export function holdAccessStatusRefresh(gate: DaemonWebSocketGate): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) => (request.type === "access.status.get.request" ? "hold" : null),
    "The access status refresh is held",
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

/** The sheet that turns access control off. Everyone keeps their sign-in, so it lists nobody. */
export async function openTurnOffAccessControl(page: Page): Promise<void> {
  await accessControlSwitch(page).click();
  await expect(accessControlSheet(page, "Turn off access control")).toBeVisible();
  await expectAccessControlSheetSays(page, "Everyone stays signed in.");
}

export async function disableAccessControl(page: Page): Promise<void> {
  await openTurnOffAccessControl(page);
  await page.getByRole("button", { name: "Turn off", exact: true }).click();
  await expectAccessControl(page, "off");
  await expectNoAccessControlSheet(page);
}

export async function enableAccessControl(page: Page): Promise<void> {
  await openEnableAccessControl(page);
  await confirmEnableAccessControl(page);
}

/** Confirms without waiting for the host, which may be away. */
export async function submitEnableAccessControl(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
}

export async function confirmEnableAccessControl(page: Page): Promise<void> {
  await submitEnableAccessControl(page);
  await expectAccessControl(page, "on");
  await expectNoAccessControlSheet(page);
}

const ACCESS_CONTROL_SHEET =
  /^(turn-on-access-control|turn-off-access-control|require-relay-invites)-/;

function accessControlSheetPart(page: Page, part: string) {
  return page.getByTestId(new RegExp(`${ACCESS_CONTROL_SHEET.source}${part}$`));
}

function accessControlSheet(page: Page, title: string) {
  return accessControlSheetPart(page, "sheet").filter({ hasText: title });
}

export async function expectAccessControlSheetSays(page: Page, sentence: string): Promise<void> {
  await expect(accessControlSheetPart(page, "info")).toHaveText(sentence);
}

/** What a new device needs once the open sheet's change is made. */
export async function expectSignInAfterChange(page: Page, status: string): Promise<void> {
  await expect(
    accessControlSheetPart(page, "after-change").getByText(status, { exact: true }),
  ).toBeVisible();
}

/** The other devices the open sheet's change leaves signed in, each with how it is signed in. */
export async function expectStaysSignedIn(
  page: Page,
  devices: { name: string; how: string }[],
): Promise<void> {
  const card = accessControlSheetPart(page, "stays");
  for (const { name, how } of devices) {
    await expect(card.getByText(name, { exact: true })).toBeVisible();
    await expect(card.getByText(how, { exact: true })).toBeVisible();
  }
}

/** A device of someone new, on the network of the host, that joined with an invite and is online. */
export async function connectInvitedDevice(
  daemon: IsolatedHostDaemon,
  { account, device }: { account: string; device: string },
) {
  const owner = await connectAsOwner(daemon, "cid_e2e_inviting_owner");
  const { token } = await owner
    .createAccessInvitation({
      targetKind: "new_account",
      targetLabel: account,
      targetPermissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
    })
    .finally(() => owner.close());
  return signInDevice(daemon, { device, invite: token });
}

/** Signs in more devices of someone who already has one, and leaves them offline. */
export async function signInMoreDevices(
  daemon: IsolatedHostDaemon,
  { account, devices }: { account: string; devices: string[] },
): Promise<void> {
  const owner = await connectAsOwner(daemon, "cid_e2e_inviting_owner");
  try {
    const { accounts } = await owner.listAccessAccounts();
    const person = accounts.find((entry) => entry.label === account);
    if (!person) throw new Error(`Host has no account named ${account}`);
    for (const device of devices) {
      const { token } = await owner.createAccessInvitation({
        targetKind: "existing_account",
        targetAccountId: person.id,
      });
      const client = await signInDevice(daemon, { device, invite: token });
      await client.close();
    }
  } finally {
    await owner.close();
  }
}

async function signInDevice(
  daemon: IsolatedHostDaemon,
  { device, invite }: { device: string; invite: string },
) {
  const client = createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: `cid_e2e_invited_${device.replace(/\W+/g, "_")}`,
    clientType: "mobile",
    clientInfo: { name: device },
    invite,
    deviceKeyStore: createMemoryDeviceKeyStore(),
    reconnect: { enabled: false },
  });
  await client.connect();
  return client;
}

export async function expectDisconnectedByAccessControl(
  page: Page,
  connections: string[],
): Promise<void> {
  await expectConnectionsListed(accessControlSheetPart(page, "disconnects"), connections);
}

/** The open sheet says how a connection it would end is connected, not that it is returning. */
export async function expectDisconnectedConnection(
  page: Page,
  { name, how }: { name: string; how: string },
): Promise<void> {
  const row = accessControlSheetPart(page, "disconnects")
    .getByTestId(/^connected-session-/)
    .filter({ hasText: name });
  await expect(row).toContainText(how);
  await expect(row).not.toContainText("Reconnecting");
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

export async function openEnableAccessControl(page: Page): Promise<void> {
  await accessControlSwitch(page).click();
  await expect(accessControlSheet(page, "Turn on access control")).toBeVisible();
}

export async function cancelAccessControlSheet(page: Page): Promise<void> {
  await accessControlSheetPart(page, "cancel").click();
  await expectNoAccessControlSheet(page);
}

export async function expectNoAccessControlSheet(page: Page): Promise<void> {
  await expect(accessControlSheetPart(page, "sheet")).toHaveCount(0);
}

/** Opens the row of a person under Shared access, which starts closed. */
export async function expandPerson(page: Page, name: string): Promise<void> {
  await sharedAccess(page).getByRole("button", { name }).first().click();
}

function sharedAccess(page: Page) {
  return page.getByTestId("devices-shared-access-card");
}

export async function expectNoSharedAccess(page: Page): Promise<void> {
  await expect(sharedAccess(page)).toHaveCount(0);
}

/** With access control on, an empty Shared access card stays visible with only `Invite someone`. */
export async function expectNoSharedAccessPeople(page: Page): Promise<void> {
  const card = sharedAccess(page);
  await expect(card).toBeVisible();
  await expect(card.getByTestId(/^devices-account-/)).toHaveCount(0);
  await expect(card.getByTestId(/^devices-invitation-/)).toHaveCount(0);
  await expect(card.getByTestId("devices-invite-someone")).toBeVisible();
}

/** The page lists this person under Shared access. */
export async function expectPersonListed(page: Page, name: string): Promise<void> {
  await expect(
    sharedAccess(page)
      .getByTestId(/^devices-account-/)
      .getByText(name, { exact: true }),
  ).toBeVisible();
}

export async function expectNoDevices(page: Page): Promise<void> {
  await expect(sharedAccess(page).getByTestId(/^devices-device-/)).toHaveCount(0);
}

type SignOutSheet = "sign-out-device" | "remove-person";

/** The row's button, the sheet's title and its confirm button all say the same word. */
export async function openSignOutDevice(page: Page, device: string): Promise<void> {
  await sharedAccess(page)
    .getByTestId(/^devices-device-/)
    .filter({ hasText: device })
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(page.getByTestId("sign-out-device-sheet")).toContainText(`Sign out ${device}`);
}

export async function openRemovePerson(page: Page, name: string): Promise<void> {
  await sharedAccess(page)
    .getByRole("button", { name: `Remove ${name}`, exact: true })
    .click();
  await expect(page.getByTestId("remove-person-sheet")).toContainText(`Remove ${name}`);
}

function confirmButton(page: Page, sheet: SignOutSheet) {
  return page.getByTestId(`${sheet}-sheet`).getByRole("button", {
    name: sheet === "sign-out-device" ? "Sign out" : "Remove",
    exact: true,
  });
}

export async function confirmSignOut(page: Page, sheet: SignOutSheet): Promise<void> {
  await confirmButton(page, sheet).click();
}

export async function expectSignOutSheetClosed(page: Page, sheet: SignOutSheet): Promise<void> {
  await expect(page.getByTestId(`${sheet}-sheet`)).toHaveCount(0);
}

export async function cancelSignOut(page: Page, sheet: SignOutSheet): Promise<void> {
  await page.getByTestId(`${sheet}-cancel`).click();
  await expectSignOutSheetClosed(page, sheet);
}

/** What the devices of the open sheet need to connect again. */
export async function expectToConnectAgain(
  page: Page,
  sheet: SignOutSheet,
  status: string,
): Promise<void> {
  await expect(
    page.getByTestId(`${sheet}-to-connect-again`).getByText(status, { exact: true }),
  ).toBeVisible();
}

/** The devices the open sheet lists under "Disconnected until signed in", all of them. */
export async function expectDisconnectedBySignOut(
  page: Page,
  sheet: SignOutSheet,
  devices: string[],
): Promise<void> {
  const rows = page.getByTestId(new RegExp(`^${sheet}-disconnects-`));
  await expect(rows).toHaveCount(devices.length);
  for (const [index, device] of devices.entries()) {
    await expect(rows.nth(index)).toContainText(device);
  }
}

/** A host that refuses a signed-out device for good gets one sentence, and no way back. */
export async function expectSignOutSaysOnly(
  page: Page,
  sheet: SignOutSheet,
  sentence: string,
): Promise<void> {
  await expect(page.getByTestId(`${sheet}-info`)).toHaveText(sentence);
  await expect(page.getByTestId(`${sheet}-to-connect-again`)).toHaveCount(0);
  await expectDisconnectedBySignOut(page, sheet, []);
}

/** Has the host refuse the next sign-out, or keeps it waiting until the test releases it. */
export function interceptSignOut(
  gate: DaemonWebSocketGate,
  decision: "refuse" | "hold",
): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) => (request.type === "access.credential.revoke.request" ? decision : null),
    "The host refused",
  );
}

export async function expectSignOutError(page: Page, message: string): Promise<void> {
  await expect(page.getByTestId("sign-out-device-error")).toContainText(message);
}

/** The sheet is still open and says, without scrolling, that the change may not have been made. */
export async function expectSheetLostConnection(
  page: Page,
  sheet:
    | SignOutSheet
    | "turn-on-access-control"
    | "turn-off-access-control"
    | "daemon-password"
    | "pair-or-invite"
    | "edit-profile",
): Promise<void> {
  const errorTestId =
    sheet === "daemon-password" ? "daemon-password-submit-error" : `${sheet}-error`;
  const error = page.getByTestId(errorTestId);
  await expect(error).toBeVisible();
  await expect(error).toHaveText(
    sheet === "pair-or-invite"
      ? "Connection lost. Reconnect to check if the invite was created."
      : "Connection lost. Reconnect to check if the change went through.",
  );
  await expect(error).toBeInViewport({ ratio: 1 });
  await expect.poll(() => isUncovered(error), "nothing is painted over the error").toBe(true);
}

export async function openAddDeviceForPerson(page: Page, name: string): Promise<void> {
  await sharedAccess(page)
    .getByRole("button", { name: "Connect another device", exact: true })
    .click();
  await expect(page.getByTestId("pair-or-invite-sheet")).toContainText(
    `Connect a device for ${name}`,
  );
}

export async function openEditProfile(page: Page): Promise<void> {
  await page.getByTestId("devices-edit-profile").click();
  await expect(page.getByTestId("edit-profile-sheet")).toBeVisible();
}

export async function submitProfileNameChange(page: Page, name: string): Promise<void> {
  await page.getByTestId("edit-profile-name").fill(name);
  await page.getByTestId("edit-profile-save").click();
}

export async function expectEditProfileClosed(page: Page): Promise<void> {
  await expect(page.getByTestId("edit-profile-sheet")).toHaveCount(0);
}

export async function expectDevicesPageOnline(page: Page): Promise<void> {
  await expect(page.getByTestId("devices-offline-banner")).toHaveCount(0);
  await expect(page.getByTestId("host-connection-error")).toHaveCount(0);
  await expect(
    page.getByTestId("devices-connect-another-device").or(page.getByTestId("devices-pair-button")),
  ).toBeEnabled();
  await expect(page.getByTestId("devices-password-row").getByRole("button")).toBeEnabled();
}

export async function expectDevicesPageStayedMountedOffline(page: Page): Promise<void> {
  await expect(page.getByText("Unable to load devices", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("host-connection-error")).toBeVisible();
  await expect(page.getByTestId("devices-offline-banner")).toHaveCount(0);
  await expect(page.getByTestId("devices-access-card")).toBeVisible();
  await expect(page.getByTestId("devices-password-row").getByRole("button")).toBeDisabled();
  await expect(page.getByTestId("devices-connect-another-device")).toBeDisabled();
}

export async function expectDevicesNeverLoadedOffline(page: Page): Promise<void> {
  await expect(
    page.getByText("Connect to this host to manage devices", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("devices-access-card")).toHaveCount(0);
  await expect(page.getByTestId("devices-shared-access-card")).toHaveCount(0);
  await expect(page.getByTestId("devices-your-account-card")).toHaveCount(0);
}

/** Whether a press on the middle of the element reaches it, and not something drawn over it. */
function isUncovered(element: Locator): Promise<boolean> {
  return element.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return node.contains(top);
  });
}

/** Presses again without moving the pointer, so it lands on what is under it now. */
export async function pressAgainInPlace(page: Page): Promise<void> {
  await page.mouse.down();
  await page.mouse.up();
}

/** Confirms, and leaves the sheet waiting for a held answer: nothing in it may move meanwhile. */
export async function expectSignOutHoldsStill(page: Page, held: ClientRequestRouteHandle) {
  const parts = ["sheet", "cancel", "confirm"].map((part) =>
    page.getByTestId(`sign-out-device-${part}`),
  );
  const measure = () => Promise.all(parts.map((part) => part.boundingBox()));
  const before = await measure();
  await confirmSignOut(page, "sign-out-device");
  await held.waitForHeldRequest();
  const confirm = page.getByTestId("sign-out-device-confirm");
  await expect(confirm).toBeDisabled();
  await expect(confirm).toHaveText("Signing out...");
  expect(await measure()).toEqual(before);
}
