import { expect, type BrowserContext, type Page } from "@playwright/test";
import { expectThisDeviceListedOnce } from "./access-control";
import { blockDeveloperDaemon } from "./developer-daemon";
import { connectToConfirmedHost, hostConfirmation, onAppUnderTest } from "./host-confirmation";
import { readAccessList, runBuiltCli, type IsolatedHostDaemon } from "./isolated-host-daemon";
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

/**
 * The account card on Devices is for this account. Its row is a button named for the account and
 * its summary; the role badge is not part of that name, which matters for the account named Owner.
 */
async function expectAccountCardFor(page: Page, account: string): Promise<void> {
  const row = page
    .getByTestId("devices-your-account-card")
    .getByRole("button", { name: new RegExp(`^${account}(,|$)`) });
  await expect(row).toBeVisible();
}

/** The account card on Devices names who this browser is signed in as. */
export async function expectSignedInAs(page: Page, account: string): Promise<void> {
  await expectAccountCardFor(page, account);
  await expectThisDeviceListedOnce(page);
}

/** The browser got in with the host password, so no account lists it as a saved device. */
export async function expectSignedInByPassword(page: Page): Promise<void> {
  await expectAccountCardFor(page, "Owner");
  const card = page.getByTestId("devices-your-account-card");
  await expect(card.getByText("This device", { exact: true })).toHaveCount(0);
}

/**
 * A browser that paired from a password sign-in. The connection it paired from has nothing to
 * revoke, so it stays listed until the host stops waiting for it to return.
 */
export async function expectPairedFromPassword(page: Page, account: string): Promise<void> {
  await expectAccountCardFor(page, account);
  const card = page.getByTestId("devices-your-account-card");
  await expect(card.getByText("This device", { exact: true })).toHaveCount(1);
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
async function submitAndReadInvite(page: Page): Promise<string> {
  await submitInvite(page);
  return readPairingLink(page);
}

/** Creates an invite on the open Devices page that adds one more device to the owner's account. */
export async function createOwnDeviceInviteLink(page: Page): Promise<string> {
  await openPairOrInviteSheet(page);
  const link = await submitAndReadInvite(page);
  await closePairOrInviteSheet(page);
  return link;
}

/** Who the host itself still holds an unredeemed invite for, as `paseo access ls` reports it. */
export async function listPendingInvitees(daemon: IsolatedHostDaemon): Promise<string[]> {
  const view = await readAccessList(daemon);
  return view.invitations.map((invitation) => invitation.target);
}

/** Creates a collaborator invite on the open Devices page. */
export async function createInviteLinkFor(page: Page, name: string): Promise<string> {
  const link = await showInviteFor(page, name);
  await closePairOrInviteSheet(page);
  return link;
}

/** Creates a collaborator invite and leaves its QR code and link on screen. */
export async function showInviteFor(page: Page, name: string): Promise<string> {
  await openPairOrInviteSheet(page);
  await chooseSomeoneElseAsCollaborator(page, name);
  return submitAndReadInvite(page);
}

/** From an ended invite, asks for another one and leaves it on screen. */
export async function showAnotherInvite(page: Page, forName: string): Promise<void> {
  await page.getByRole("button", { name: "Create new invite", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(forName);
  await submitAndReadInvite(page);
}

/** The next invite starts without the name of the person who already joined. */
export async function showNextInviteFor(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Create new invite", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("");
  await chooseSomeoneElseAsCollaborator(page, name);
  await submitAndReadInvite(page);
}

async function expectSpentLinkGone(page: Page): Promise<void> {
  await expect(page.getByRole("img", { name: "Pairing QR code" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Pairing link" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create new invite", exact: true })).toBeVisible();
}

export async function expectInviteJoined(page: Page, name: string): Promise<void> {
  await expect(page.getByTestId("pair-or-invite-joined")).toContainText(`${name} joined`, {
    timeout: 30_000,
  });
  await expectSpentLinkGone(page);
}

export async function expectInviteNoLongerActive(page: Page): Promise<void> {
  await expect(page.getByTestId("pair-or-invite-inactive")).toContainText(
    "Invite no longer active",
    { timeout: 30_000 },
  );
  await expectSpentLinkGone(page);
}

/** Opens the invite link in a browser that has never seen this host, and connects with it. */
export async function joinFromAnotherBrowser(
  context: BrowserContext,
  owner: Page,
  link: string,
): Promise<void> {
  const invitee = await context.newPage();
  await blockDeveloperDaemon(invitee);
  await invitee.goto(new URL(onAppUnderTest(link), owner.url()).toString());
  await connectToConfirmedHost(invitee);
}

/** Revokes the invite waiting for `invitee` from outside the app, as `paseo access revoke` does. */
export async function revokeInviteFor(daemon: IsolatedHostDaemon, invitee: string): Promise<void> {
  const { invitations } = await readAccessList(daemon);
  const invite = invitations.find((pending) => pending.target === invitee);
  if (!invite) throw new Error(`No pending invite for ${invitee}`);
  await runBuiltCli(["access", "revoke", invite.id, "--home", daemon.paseoHome, "--json"]);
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
