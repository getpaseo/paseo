import { expect, type Locator, type Page } from "@playwright/test";

export interface LinkedHost {
  serverId: string;
  relayEndpoint: string;
  daemonPublicKeyB64: string;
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

export async function expectHostConfirmationFor(page: Page, host: LinkedHost): Promise<void> {
  const sheet = hostConfirmation(page);
  await expect(sheet.getByText("Connect to this host?", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(sheet.getByTestId("host-confirmation-server-id")).toHaveText(host.serverId);
  await expect(sheet.getByTestId("host-confirmation-relay")).toHaveText(host.relayEndpoint);
}

/** A daemon key as the confirmation sheet shortens it. */
export function daemonKeyFingerprint(daemonPublicKeyB64: string): string {
  const key = daemonPublicKeyB64.replace(/[^A-Za-z0-9]/g, "");
  const group = (value: string) => value.replace(/(.{4})/g, "$1 ").trim();
  return `${group(key.slice(0, 8))} … ${group(key.slice(-8))}`;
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
  await expect(sheet.getByTestId("host-confirmation-saved-host")).toHaveText(expected.savedHost);
  await expect(sheet.getByTestId("host-confirmation-saved-fingerprint")).toHaveText(
    expected.savedKey,
  );
  await expect(sheet.getByTestId("host-confirmation-fingerprint")).toHaveText(expected.newKey);
  await expect(sheet.getByTestId("host-confirmation-relay")).toHaveText(expected.relayEndpoint);
  await expect(sheet.getByText(/clears any saved password for this host/)).toBeVisible();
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
