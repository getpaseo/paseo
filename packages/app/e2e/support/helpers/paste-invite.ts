import { expect, type Page } from "@playwright/test";
import { expectThisDeviceListedOnce } from "./access-control";
import { connectToConfirmedHost, hostConfirmation } from "./host-confirmation";
import { runBuiltCli, type IsolatedHostDaemon } from "./isolated-host-daemon";
import {
  chooseSomeoneElseAsCollaborator,
  closePairOrInviteSheet,
  openPairOrInviteSheet,
  readPairingLink,
  submitInvite,
} from "./pair-device";
import {
  openAddHostFlow,
  openClientHostSettings,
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
  await expectThisDeviceListedOnce(page);
}

/** The host page names who this browser is signed in as, followed by that account's role. */
export async function expectHostPageAccount(
  page: Page,
  host: { serverId: string },
  account: { name: string; role: "Owner" | "Collaborator" },
): Promise<void> {
  await openClientHostSettings(page, host.serverId);
  // The owner account is named like its role, so both labels have to show, not just one of them.
  const labels = page
    .getByTestId("host-page-account-card")
    .getByText(new RegExp(`^(${account.name}|${account.role})$`))
    .filter({ visible: true });
  await expect(labels).toHaveText([account.name, account.role]);
}

/** Submits the open invite sheet and returns the link the owner would send. */
async function takeInviteLink(page: Page): Promise<string> {
  await submitInvite(page);
  const link = await readPairingLink(page);
  await closePairOrInviteSheet(page);
  return link;
}

/** Creates an invite on the open Devices page that adds one more device to the owner's account. */
export async function createOwnDeviceInviteLink(page: Page): Promise<string> {
  await openPairOrInviteSheet(page);
  return takeInviteLink(page);
}

/** Who the host itself still holds an unredeemed invite for, as `paseo access ls` reports it. */
export async function listPendingInvitees(daemon: IsolatedHostDaemon): Promise<string[]> {
  const stdout = await runBuiltCli(["access", "ls", "--home", daemon.paseoHome, "--json"]);
  const view = JSON.parse(stdout) as { invitations: { target: string }[] };
  return view.invitations.map((invitation) => invitation.target);
}

/** Creates a collaborator invite on the open Devices page. */
export async function createInviteLinkFor(page: Page, name: string): Promise<string> {
  await openPairOrInviteSheet(page);
  await chooseSomeoneElseAsCollaborator(page, name);
  return takeInviteLink(page);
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
  await expect(
    hostConfirmation(page).getByText("Connect to this host?", { exact: true }),
  ).toBeVisible();
  await connectToConfirmedHost(page);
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
