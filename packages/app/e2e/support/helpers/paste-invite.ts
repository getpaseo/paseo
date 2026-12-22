import { expect, type Page } from "@playwright/test";
import {
  chooseSomeoneElseAsCollaborator,
  closePairOrInviteSheet,
  openPairOrInviteSheet,
  submitInvite,
} from "./pair-device";
import {
  openAddHostFlow,
  openSettingsHostSection,
  selectHostConnectionType,
  selectSettingsHost,
} from "./settings";

export async function openHostDevices(page: Page, host: { serverId: string }): Promise<void> {
  await selectSettingsHost(page, host.serverId);
  await openSettingsHostSection(page, host.serverId, "devices");
  await expect(page.getByTestId("devices-your-account-card")).toBeVisible();
}

/** The account card on Devices names who this browser is signed in as. */
export async function expectSignedInAs(page: Page, account: string): Promise<void> {
  const card = page.getByTestId("devices-your-account-card");
  // The name comes first in the row; the owner's role badge repeats the same word.
  await expect(card.getByText(account, { exact: true }).first()).toBeVisible();
  await expect(card.getByText("This device", { exact: true })).toHaveCount(1);
}

/** Creates an invite on the open Devices page and returns the link the owner would send. */
export async function createInviteLinkFor(page: Page, name: string): Promise<string> {
  await openPairOrInviteSheet(page);
  await chooseSomeoneElseAsCollaborator(page, name);
  await submitInvite(page);
  const link = page.getByRole("textbox", { name: "Pairing link" });
  await expect(link).toHaveValue(/#offer=/);
  const value = await link.inputValue();
  await closePairOrInviteSheet(page);
  return value;
}

export async function openPasteLink(page: Page): Promise<void> {
  await openAddHostFlow(page);
  await selectHostConnectionType(page, "relay");
  await expect(page.getByTestId("pair-link-modal")).toBeVisible();
}

export async function submitPastedLink(page: Page, link: string): Promise<void> {
  await page.getByTestId("pair-link-input").fill(link);
  await page.getByTestId("pair-link-submit").click();
}

/** A link that adds a route to a saved host asks before the app connects through it. */
export async function confirmNewRouteToHost(page: Page): Promise<void> {
  await expect(page.getByText("Connect to this host?", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
}

export async function expectPastedLinkAccepted(page: Page): Promise<void> {
  await expect(page.getByTestId("pair-link-modal")).toHaveCount(0, { timeout: 30_000 });
}

/** A dead invite is explained and offers no password: a password would not revive it. */
export async function expectInviteRefused(page: Page, title: string): Promise<void> {
  const refusal = page.getByTestId("pair-link-refusal");
  await expect(refusal).toContainText(title, { timeout: 30_000 });
  await expect(page.getByTestId("pair-link-password-input")).toHaveCount(0);
}
