import { expect, type Locator, type Page } from "@playwright/test";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { getHostName } from "../../../../server/src/server/host-name";

export interface LinkedHost {
  serverId: string;
  relayEndpoint: string;
  daemonPublicKeyB64: string;
}

/**
 * Where pairing links open. `/` redirects to `/new` on its own, so starting in
 * settings leaves the pairing link as the only thing that can move the app.
 */
export const PAIRING_LANDING_ROUTE = "/settings/general";

/** A shared link as the app under test receives it. */
export function onAppUnderTest(link: string): string {
  return `${PAIRING_LANDING_ROUTE}${new URL(link).hash}`;
}

export function buildPairingLink(host: LinkedHost): string {
  const offer = {
    v: 2,
    serverId: host.serverId,
    daemonPublicKeyB64: host.daemonPublicKeyB64,
    relay: { endpoint: host.relayEndpoint, useTls: false },
  };
  const encoded = Buffer.from(JSON.stringify(offer), "utf8").toString("base64url");
  return `${PAIRING_LANDING_ROUTE}#offer=${encoded}`;
}

/** Loads the app from a pairing link, the way opening the link in a browser does. */
export async function openPairingLink(page: Page, link: string): Promise<void> {
  // Leave the link's page first so the link always loads the app from scratch.
  await page.goto("/");
  await page.goto(link);
}

/** Reopens a link from a fresh document while retaining hosts saved through the UI. */
export async function reopenPairingLinkWithSavedHosts(page: Page, link: string): Promise<void> {
  for (const target of ["/", link]) {
    // The fixture otherwise replaces the registry on every document load.
    await page.evaluate(() => {
      const nonce = localStorage.getItem("@paseo:e2e-seed-nonce");
      if (!nonce) throw new Error("Expected the e2e seed nonce before reopening a pairing link.");
      localStorage.setItem("@paseo:e2e-disable-default-seed-once", nonce);
    });
    await page.goto(target);
  }
}

export function hostConfirmation(page: Page): Locator {
  return page.getByTestId("host-confirmation");
}

export async function expectHostConfirmationFor(
  page: Page,
  host: Pick<LinkedHost, "serverId" | "relayEndpoint">,
): Promise<void> {
  const sheet = hostConfirmation(page);
  await expect(sheet.getByText("Connect to this host?", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(sheet.getByTestId("host-confirmation-server-id")).toHaveText(host.serverId);
  await expect(sheet.getByTestId("host-confirmation-relay")).toHaveText(host.relayEndpoint);
}

/** What the app shows for a pairing link's daemon key: its first and last eight characters. */
export function keyFingerprintOf(pairingLink: string): string {
  const offer = parseConnectionOfferFromUrl(new URL(pairingLink, "http://app").href);
  if (!offer) throw new Error("Expected a pairing link");
  const key = offer.daemonPublicKeyB64.replace(/[^A-Za-z0-9]/g, "");
  return `${key.slice(0, 4)} ${key.slice(4, 8)} … ${key.slice(-8, -4)} ${key.slice(-4)}`;
}

/** The warning shown when a link names a saved host but carries a different daemon key. */
export async function expectHostIdentityChangedWarning(
  page: Page,
  expected: { savedHost: string; savedKey: string; newKey: string; relayEndpoint: string },
): Promise<void> {
  const sheet = hostConfirmation(page);
  await expect(sheet.getByText("Host identity changed", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(sheet.getByTestId("host-confirmation-saved-host")).toContainText(expected.savedHost);
  await expect(sheet.getByTestId("host-confirmation-saved-fingerprint")).toHaveText(
    expected.savedKey,
  );
  await expect(sheet.getByTestId("host-confirmation-fingerprint")).toHaveText(expected.newKey);
  await expect(sheet.getByTestId("host-confirmation-relay")).toHaveText(expected.relayEndpoint);
  await expect(sheet.getByText(/clears any saved password for this host/)).toBeVisible();
}

/** The question shown when an opened link would sign in to a saved host again. */
export async function expectReplaceLoginQuestion(page: Page): Promise<void> {
  const sheet = hostConfirmation(page);
  await expect(sheet.getByText("Replace your login?", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // The saved host goes by its label, which the app took from the host's name.
  await expect(sheet.getByTestId("host-confirmation-saved-host")).toHaveText(getHostName());
}

export async function replaceLogin(page: Page): Promise<void> {
  await hostConfirmation(page).getByRole("button", { name: "Replace login", exact: true }).click();
  await expect(hostConfirmation(page)).toHaveCount(0);
}

export async function replaceHostIdentity(page: Page): Promise<void> {
  await hostConfirmation(page)
    .getByRole("button", { name: "Replace host identity", exact: true })
    .click();
  await expect(hostConfirmation(page)).toHaveCount(0);
}

export async function cancelHostConfirmation(page: Page): Promise<void> {
  await hostConfirmation(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(hostConfirmation(page)).toHaveCount(0);
}

export async function connectToConfirmedHost(page: Page): Promise<void> {
  await hostConfirmation(page).getByRole("button", { name: "Connect", exact: true }).click();
  await expect(hostConfirmation(page)).toHaveCount(0);
}

/** Checks the host picker on the settings page the app is already showing. */
export async function expectHostInHostPicker(
  page: Page,
  serverId: string,
  expected: "listed" | "not listed",
): Promise<void> {
  await page.getByTestId("settings-host-picker").click();
  await expect(page.getByTestId(`settings-host-picker-item-${serverId}`)).toHaveCount(
    expected === "listed" ? 1 : 0,
  );
  await page.keyboard.press("Escape");
}
