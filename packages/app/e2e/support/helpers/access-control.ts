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

/** The page lists this one, and leaves out command line and MCP connections. */
export async function expectOnlyOtherConnection(page: Page, name: string): Promise<void> {
  const card = page.getByTestId("devices-other-connections-card");
  await expect(card.getByText(name, { exact: true })).toBeVisible();
  await expect(card.getByText(/^(CLI|MCP)$/)).toHaveCount(0);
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

export async function confirmEnableAccessControl(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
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

/** The open sheet does not say yet what the change does to this device. */
export async function expectAccessControlSheetChecking(page: Page): Promise<void> {
  await expect(accessControlSheetPart(page, "info-checking")).toBeVisible();
  await expect(accessControlSheetPart(page, "info")).toHaveCount(0);
}

/** Keeps the full list of connections from reaching the page until the test releases it. */
export function holdConnections(gate: DaemonWebSocketGate): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) =>
      request.type === "daemon.clients.list.request" && request.includeInternal === true
        ? "hold"
        : null,
    "The list of connections is held",
  );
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
  const client = createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: "cid_e2e_invited_device",
    clientType: "mobile",
    clientInfo: { name: device },
    invite: token,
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

/** The open sheet names a connection it would end, with how it is connected and nothing else. */
export async function expectDisconnectedConnection(
  page: Page,
  { name, how }: { name: string; how: string },
): Promise<void> {
  const row = accessControlSheetPart(page, "disconnects")
    .getByTestId(/^connected-session-/)
    .filter({ hasText: name });
  await expect(row).toHaveText(`${name}${how}`);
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

export async function expectRelayLatchWarning(page: Page): Promise<void> {
  await expect(page.getByTestId("relay-latch-warning")).toBeVisible();
}
