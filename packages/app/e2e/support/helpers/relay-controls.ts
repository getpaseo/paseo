import { createHostClient } from "@getpaseo/client/node";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { expect, type Page } from "@playwright/test";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { openSettings } from "./app";
import { connectToConfirmedHost, openPairingLink } from "./host-confirmation";
import type { IsolatedHostDaemon } from "./isolated-host-daemon";
import { expandWaysToConnect } from "./pair-device";
import { pairingLinkFor } from "./relay-host";
import { expectAppRoute } from "./route-assertions";
import { openSettingsHostSection, selectSettingsHost } from "./settings";

function relaySwitch(page: Page) {
  return page.getByRole("switch", { name: "Relay", exact: true });
}

function turnOffRelaySheet(page: Page) {
  return page.getByTestId("turn-off-relay-sheet");
}

/** The switch, and the line under it that says how the connection is doing. */
export async function expectRelay(page: Page, state: "on" | "off", line: string): Promise<void> {
  await expect(page.getByTestId("devices-relay-row").getByText(line, { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(relaySwitch(page)).toBeChecked({ checked: state === "on" });
}

/** Nobody is connected through Relay, so the switch turns it off without asking. */
export async function turnRelayOffAtOnce(page: Page): Promise<void> {
  await relaySwitch(page).click();
  await expect(relaySwitch(page)).not.toBeChecked();
  await expect(turnOffRelaySheet(page)).toHaveCount(0);
}

export async function turnRelayOn(page: Page): Promise<void> {
  await relaySwitch(page).click();
  await expect(relaySwitch(page)).toBeChecked();
}

/** Someone is connected through Relay, so the switch asks and stays on. */
export async function openTurnOffRelay(page: Page): Promise<void> {
  await relaySwitch(page).click();
  await expect(turnOffRelaySheet(page)).toBeVisible();
  await expect(turnOffRelaySheet(page)).toContainText("Turn off Relay?");
}

export async function expectTurnOffRelayLists(page: Page, devices: string[]): Promise<void> {
  const rows = page.getByTestId("turn-off-relay-disconnects").getByTestId(/^connected-session-/);
  await expect(rows).toHaveText(devices.map((device) => new RegExp(device)));
}

export async function expectTurnOffRelayWarnsThisDevice(page: Page): Promise<void> {
  await expect(page.getByTestId("turn-off-relay-this-device")).toHaveText(
    "This device uses Relay and will disconnect right away. You'll need local or direct access to turn Relay back on.",
  );
}

export async function cancelTurnOffRelay(page: Page): Promise<void> {
  await turnOffRelaySheet(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(turnOffRelaySheet(page)).toHaveCount(0);
  await expect(relaySwitch(page)).toBeChecked();
}

export async function confirmTurnOffRelay(page: Page): Promise<void> {
  await turnOffRelaySheet(page)
    .getByRole("button", { name: "Turn off Relay", exact: true })
    .click();
  await expect(turnOffRelaySheet(page)).toHaveCount(0);
}

function relayServerSheet(page: Page) {
  return page.getByTestId("relay-server-sheet");
}

export async function openRelayServer(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Relay server", exact: true }).click();
  await expect(relayServerSheet(page)).toBeVisible();
}

export async function pickDefaultRelay(page: Page): Promise<void> {
  await relayServerSheet(page).getByRole("radio", { name: "Default" }).click();
  await expectDefaultRelayPicked(page);
}

export async function expectDefaultRelayPicked(page: Page): Promise<void> {
  const sheet = relayServerSheet(page);
  await expect(sheet.getByRole("radio", { name: "Default" })).toBeChecked();
  await expect(sheet.getByText("Traffic is end-to-end encrypted.")).toBeVisible();
}

/** Types a plain address, and sees what the host makes of it. */
export async function enterCustomRelay(page: Page, endpoint: string): Promise<void> {
  const sheet = relayServerSheet(page);
  await sheet.getByRole("radio", { name: "Custom" }).click();
  await sheet.getByRole("textbox", { name: "Endpoint" }).fill(endpoint);
  await expect(sheet.getByText(`Uses ws://${endpoint} (no TLS)`, { exact: true })).toBeVisible();
}

export async function expectRelayServerDisconnects(page: Page, devices: string[]): Promise<void> {
  await expect(page.getByTestId("relay-server-warning")).toHaveText(
    "These devices will disconnect and need a new invite link to reconnect.",
  );
  const rows = page.getByTestId("relay-server-disconnects").getByTestId(/^connected-session-/);
  await expect(rows).toHaveText(devices.map((device) => new RegExp(device)));
}

export async function expectRelayServerDisconnectsNobody(page: Page): Promise<void> {
  await expect(relayServerSheet(page)).toBeVisible();
  await expect(page.getByTestId("relay-server-warning")).toHaveCount(0);
}

export async function saveRelayServer(page: Page): Promise<void> {
  await relayServerSheet(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(relayServerSheet(page)).toHaveCount(0);
}

export async function cancelRelayServer(page: Page): Promise<void> {
  await relayServerSheet(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(relayServerSheet(page)).toHaveCount(0);
}

/** The switch shows where Relay is and cannot be used, because `source` decides it at startup. */
export async function expectRelayLockedOff(page: Page, source: string): Promise<void> {
  await expectRelay(page, "off", `Set by ${source}`);
  await expect(relaySwitch(page)).toBeDisabled();
}

/** Connect another device says who turned Relay off, and offers no button that would be refused. */
export async function expectRelayLockedOffInPairOrInvite(
  page: Page,
  source: string,
): Promise<void> {
  const notice = page.getByTestId("pair-or-invite-relay-off");
  await expect(notice).toContainText("Relay is off on this host");
  await expect(notice).toContainText(`Set by ${source}`);
  await expect(page.getByRole("button", { name: "Enable relay", exact: true })).toHaveCount(0);
}

export async function expectPairingLinkUses(
  daemon: IsolatedHostDaemon,
  endpoint: string,
): Promise<void> {
  const offer = parseConnectionOfferFromUrl(await pairingLinkFor(daemon));
  expect(offer?.relay.endpoint).toBe(endpoint);
}

/** A phone that opened the host's pairing link, connected through its relay. */
export async function connectPhoneOverRelay(daemon: IsolatedHostDaemon, name: string) {
  const link = new URL(await pairingLinkFor(daemon), "https://app.paseo.sh");
  const phone = createHostClient(link.href, {
    clientId: `cid_e2e_relay_${name}`,
    clientType: "mobile",
    clientInfo: { name, platform: "ios" },
    reconnect: { enabled: false },
  });
  await phone.connect();
  return phone;
}

export type RelayPhone = Awaited<ReturnType<typeof connectPhoneOverRelay>>;

export async function expectPhoneConnected(phone: RelayPhone, connected: boolean): Promise<void> {
  await expect.poll(() => phone.isConnected).toBe(connected);
}

/** Reaches the host through its relay link, the way a phone away from home does. */
export async function openDevicesPageOverRelay(
  page: Page,
  daemon: IsolatedHostDaemon,
): Promise<void> {
  await openPairingLink(page, await pairingLinkFor(daemon));
  await connectToConfirmedHost(page);
  await expectAppRoute(page, buildNewWorkspaceRoute({ serverId: daemon.serverId }), {
    timeout: 30_000,
  });
  await openSettings(page);
  await selectSettingsHost(page, daemon.serverId);
  await openSettingsHostSection(page, daemon.serverId, "devices");
  await expandWaysToConnect(page);
}

/** The relay this page came through is gone, so the row keeps what it last knew and locks. */
export async function expectDisconnectedByRelayTurnOff(page: Page): Promise<void> {
  await expect(
    page.getByTestId("host-connection-error").or(page.getByTestId("devices-offline-banner")),
  ).toBeVisible();
  await expect(relaySwitch(page)).toBeDisabled();
}
