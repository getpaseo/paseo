import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  activeDeviceCount,
  directInviteLink,
  inviteAnotherDevice,
  inviteNewAccount,
  pairingLinkWithoutInvite,
  pendingInvitationIds,
  revokeAccount,
  revokeEveryDevice,
  revokeInvitation,
} from "../support/helpers/host-access-cli";
import {
  cancelInviteConfirmation,
  confirmLoginReplacement,
  expectAccountOnHostPage,
  expectDirectLinkToAnotherHostRejected,
  expectHostRemovable,
  expectLinkForAnotherHostRejected,
  expectLinkRefused,
  expectRefusalSheet,
  expectRefusalSheetWithoutRemoveHost,
  joinFromInviteLink,
  leaveHostFromHostPage,
  openHostPage,
  openInviteLink,
  openPasteLinkFromRefusal,
  pairWithPasswordFromLink,
  removeHostFromRefusalSheet,
  submitLinkOnRefusalRecovery,
  wasTextShownDuring,
} from "../support/helpers/host-access-recovery";
import { connectFromHostQuestion, openPairingLink } from "../support/helpers/host-confirmation";
import { installDesktopWithLocalDaemon } from "../support/helpers/pair-device";
import { startRelayedHost, startRelayedHostPair } from "../support/helpers/relayed-host";
import { openClientHostSettings } from "../support/helpers/settings";

test("invite links join, replace a login, recover from revocation and leave the host", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const hosts = await startRelayedHostPair(["access-recovery", "access-recovery-other"]);
  const { daemon } = hosts.first;
  const other = hosts.second;

  try {
    await gotoAppShell(page);

    await test.step("a dead invite opened from outside explains itself", async () => {
      const dead = await inviteNewAccount(daemon, "nobody");
      await revokeInvitation(daemon, dead);
      await openInviteLink(page, dead);
      await connectFromHostQuestion(page);
      await expectLinkRefused(page, "Invite already used");
    });

    await test.step("a good invite opened from outside joins the host", async () => {
      const invite = await inviteNewAccount(daemon, "demo");
      await openInviteLink(page, invite);
      await joinFromInviteLink(page, daemon);
      await openHostPage(page, daemon);
      await expectAccountOnHostPage(page, { name: "demo", role: "Collaborator" });
    });

    await test.step("an invite for a saved host asks before replacing the login", async () => {
      const invite = await inviteNewAccount(daemon, "reviewer");
      await openInviteLink(page, invite);
      await cancelInviteConfirmation(page);
      await test.expect.poll(() => pendingInvitationIds(daemon)).toContain(invite.invitationId);
      // Cancel leaves the user where the link found them, in Settings.
      await openClientHostSettings(page, daemon.serverId);
      await expectAccountOnHostPage(page, { name: "demo", role: "Collaborator" });

      await openInviteLink(page, invite);
      await confirmLoginReplacement(page, daemon);
      await openHostPage(page, daemon);
      await expectAccountOnHostPage(page, { name: "reviewer", role: "Collaborator" });
    });

    await test.step("a device revoked while connected can pair again from the sheet", async () => {
      const closeReason = { text: "Credential revoked" };
      const showedCloseReason = await wasTextShownDuring(page, closeReason, async () => {
        await revokeEveryDevice(daemon, "reviewer");
        await expectRefusalSheet(page, "Device access revoked");
      });
      // The app asks the host why right away instead of showing how the socket closed.
      test.expect(showedCloseReason).toBe(false);
      await openPasteLinkFromRefusal(page);
      await expectLinkForAnotherHostRejected(page);
      const elsewhere = await inviteNewAccount(other.daemon, "elsewhere");
      await expectDirectLinkToAnotherHostRejected(page, directInviteLink(other.daemon, elsewhere));
      await test.expect
        .poll(() => pendingInvitationIds(other.daemon))
        .toContain(elsewhere.invitationId);
      await submitLinkOnRefusalRecovery(page, await inviteAnotherDevice(daemon, "reviewer"));
      await expectAccountOnHostPage(page, { name: "reviewer", role: "Collaborator" });
    });

    await test.step("an account revoked while connected can remove the host", async () => {
      await revokeAccount(daemon, "reviewer");
      await expectRefusalSheet(page, "Access revoked");
      await removeHostFromRefusalSheet(page, daemon);
    });

    await test.step("a signed-in account can leave the host", async () => {
      const invite = await inviteNewAccount(daemon, "guest");
      await openInviteLink(page, invite);
      await joinFromInviteLink(page, daemon);
      await openHostPage(page, daemon);
      await expectHostRemovable(page, "Leave host");
      await test.expect.poll(() => activeDeviceCount(daemon, "guest")).toBe(1);
      await leaveHostFromHostPage(page, daemon);
      await test.expect.poll(() => activeDeviceCount(daemon, "guest")).toBe(0);
    });
  } finally {
    await hosts.close();
  }
});

test("an opened pairing link for a password host asks for the password", async ({ page }) => {
  test.setTimeout(120_000);
  const password = "opened-link-password";
  const host = await startRelayedHost("access-recovery-password", { password });

  try {
    const link = await pairingLinkWithoutInvite(host.daemon);
    await openPairingLink(page, link.path);
    await connectFromHostQuestion(page);
    await pairWithPasswordFromLink(page, host.daemon, password);
  } finally {
    await host.close();
  }
});

test("the desktop's own daemon offers no Remove host when it refuses", async ({ page }) => {
  test.setTimeout(120_000);
  const host = await startRelayedHost("access-recovery-local");
  const { daemon } = host;

  try {
    await installDesktopWithLocalDaemon(page, daemon.serverId);
    await gotoAppShell(page);
    const invite = await inviteNewAccount(daemon, "demo");
    await openInviteLink(page, invite);
    await joinFromInviteLink(page, daemon);
    await openHostPage(page, daemon);
    await revokeAccount(daemon, "demo");
    await expectRefusalSheetWithoutRemoveHost(page, "Access revoked");
  } finally {
    await host.close();
  }
});
