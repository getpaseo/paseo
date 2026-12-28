import { expect } from "@playwright/test";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { enableAccessControl, expectAccessControl } from "../support/helpers/access-control";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import {
  cancelHostConfirmation,
  expectReplaceLoginQuestion,
  onAppUnderTest,
  PAIRING_LANDING_ROUTE,
  reopenPairingLinkWithSavedHosts,
  replaceLogin,
} from "../support/helpers/host-confirmation";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { expectPairingSheetClosed } from "../support/helpers/opened-link";
import { renameHostFromSettings } from "../support/helpers/hosts";
import { expectInviteSomeoneHidden, expectPendingInviteFor } from "../support/helpers/pair-device";
import {
  confirmNewRouteToHost,
  createInviteLinkFor,
  createOwnDeviceInviteLink,
  expectDeviceSignedIn,
  expectHostPageAccount,
  expectInviteJoined,
  expectInviteNoLongerActive,
  expectInviteRefused,
  expectPastedLinkAccepted,
  expectSignedInAs,
  expectSignedInByPassword,
  joinFromAnotherBrowser,
  listPendingInvitees,
  openHostDevices,
  openPasteLink,
  revokeInviteFor,
  showAnotherInvite,
  showConnectAnotherDevice,
  showInviteFor,
  showNextInviteFor,
  submitPastedLink,
} from "../support/helpers/paste-invite";
import { startRelayHost } from "../support/helpers/relay-host";
import { expectAppRoute } from "../support/helpers/route-assertions";
import {
  addDirectHostFromSettings,
  openClientHostSettings,
  removeCurrentHostFromSettings,
} from "../support/helpers/settings";

const PASSWORD = "invite-link-password";
const SAVED_LABEL = "Studio Mac";

/** A password-protected daemon with a relay, and the address its owner types to add it. */
async function startSharedHost(serverId: string) {
  const host = await startRelayHost(serverId, { password: PASSWORD });
  return { ...host, address: { host: "127.0.0.1", port: host.daemon.port, password: PASSWORD } };
}

test("an already paired device switches accounts by pasting invite links", async ({ page }) => {
  const host = await startSharedHost("invite-paste-link");
  const { daemon, address } = host;
  let demoLink = "";
  let reviewerLink = "";

  try {
    await test.step("joins the protected host as its owner", async () => {
      await gotoAppShell(page);
      await openSettings(page);
      await addDirectHostFromSettings(page, address);
      await openHostDevices(page, daemon);
      await expectSignedInByPassword(page);
      await expectAccessControl(page, "off");
      await expectInviteSomeoneHidden(page);
      await enableAccessControl(page);
      demoLink = await createInviteLinkFor(page, "demo");
      reviewerLink = await createInviteLinkFor(page, "reviewer");
      await expectHostPageAccount(page, daemon, { name: "Owner", role: "Owner" });
    });

    await test.step("pastes the demo invite and becomes demo at once", async () => {
      await openPasteLink(page);
      await submitPastedLink(page, demoLink);
      await confirmNewRouteToHost(page);
      await expectPastedLinkAccepted(page);
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "demo");
      await expectHostPageAccount(page, daemon, { name: "demo", role: "Collaborator" });
    });

    await test.step("is told the demo invite is spent, then accepts a fresh one", async () => {
      await openPasteLink(page);
      await submitPastedLink(page, demoLink);
      await expectInviteRefused(page, "Invite already used");

      await page.getByTestId("pair-link-input").fill(reviewerLink);
      await expect(page.getByTestId("pair-link-refusal")).toHaveCount(0);
      await page.getByTestId("pair-link-submit").click();
      await expectPastedLinkAccepted(page);
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "reviewer");
    });

    await test.step("removes the host and joins again as the owner", async () => {
      await openClientHostSettings(page, daemon.serverId);
      await removeCurrentHostFromSettings(page);
      await addDirectHostFromSettings(page, address);
      await openHostDevices(page, daemon);
      // Neither password sign-in saved this browser under the owner.
      await expectSignedInByPassword(page);
    });
  } finally {
    await host.close();
  }
});

test("an opened invite link asks before it replaces a saved login", async ({ page }) => {
  const host = await startSharedHost("invite-open-link");
  const { daemon, address } = host;
  let demoLink = "";

  try {
    await test.step("the owner saves the host's relay route and invites demo", async () => {
      await gotoAppShell(page);
      await openSettings(page);
      await addDirectHostFromSettings(page, address);
      await openHostDevices(page, daemon);
      const ownLink = await createOwnDeviceInviteLink(page);
      await openPasteLink(page);
      await submitPastedLink(page, ownLink);
      await confirmNewRouteToHost(page);
      await expectPastedLinkAccepted(page);
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "Owner");
      await enableAccessControl(page);
      demoLink = onAppUnderTest(await createInviteLinkFor(page, "demo"));
      await openClientHostSettings(page, daemon.serverId);
      await renameHostFromSettings(page, SAVED_LABEL);
    });

    await test.step("Cancel keeps the owner signed in and the invite unused", async () => {
      await reopenPairingLinkWithSavedHosts(page, demoLink);
      await expectReplaceLoginQuestion(page, SAVED_LABEL);
      await cancelHostConfirmation(page);
      await expectPairingSheetClosed(page);
      await expectAppRoute(page, PAIRING_LANDING_ROUTE);
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "Owner");
      await expectPendingInviteFor(page, "demo", "Collaborator");
      expect(await listPendingInvitees(daemon)).toEqual(["demo"]);
    });

    await test.step("Replace login switches to demo", async () => {
      await reopenPairingLinkWithSavedHosts(page, demoLink);
      await expectReplaceLoginQuestion(page, SAVED_LABEL);
      await replaceLogin(page);
      await expectAppRoute(page, buildNewWorkspaceRoute({ serverId: daemon.serverId }));
      await openSettings(page);
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "demo");
    });
  } finally {
    await host.close();
  }
});

test("the open invite sheet says what became of the invite", async ({ browser, page }) => {
  const host = await startSharedHost("invite-live-status");
  const { daemon, address } = host;
  const ownerConnection = await installDaemonWebSocketGate(page, { port: daemon.port });
  const secondDevice = await browser.newContext();
  const invitee = await browser.newContext();

  try {
    await test.step("a password-only owner connects another device straight from QR", async () => {
      await gotoAppShell(page);
      await openSettings(page);
      await addDirectHostFromSettings(page, address);
      await openHostDevices(page, daemon);
      await expectSignedInByPassword(page);
      const ownDeviceLink = await showConnectAnotherDevice(page);
      await joinFromAnotherBrowser(secondDevice, page, ownDeviceLink);
      await expectDeviceSignedIn(page);
      await page.getByRole("button", { name: "Done", exact: true }).click();
    });

    await test.step("the owner invites demo as Collaborator and someone else redeems it", async () => {
      await enableAccessControl(page);
      const link = await showInviteFor(page, "demo", "collaborator");
      await joinFromAnotherBrowser(invitee, page, link);
      await expectInviteJoined(page, "demo");
    });

    await test.step("an invite revoked elsewhere stops being offered", async () => {
      await showNextInviteFor(page, "reviewer");
      await revokeInviteFor(daemon, "reviewer");
      await expectInviteNoLongerActive(page);
    });

    await test.step("a revoke missed while disconnected shows on reconnect", async () => {
      await showAnotherInvite(page, "reviewer");
      await ownerConnection.drop();
      await ownerConnection.waitForBlockedConnection();
      await revokeInviteFor(daemon, "reviewer");
      ownerConnection.restore();
      await expectInviteNoLongerActive(page);
    });
  } finally {
    await secondDevice.close();
    await invitee.close();
    await host.close();
  }
});
