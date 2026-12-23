import { expect } from "@playwright/test";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { startLocalRelayBridge } from "../../../server/src/server/test-utils/local-relay";
import { test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import {
  cancelHostConfirmation,
  expectReplaceLoginQuestion,
  onAppUnderTest,
  PAIRING_LANDING_ROUTE,
  reopenPairingLinkWithSavedHosts,
  replaceLogin,
} from "../support/helpers/host-confirmation";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { expectPendingInviteFor } from "../support/helpers/pair-device";
import {
  confirmNewRouteToHost,
  createInviteLinkFor,
  createOwnDeviceInviteLink,
  expectHostPageAccount,
  expectInviteRefused,
  expectPastedLinkAccepted,
  expectSignedInAs,
  listPendingInvitees,
  openHostDevices,
  openPasteLink,
  submitPastedLink,
} from "../support/helpers/paste-invite";
import { expectAppRoute } from "../support/helpers/route-assertions";
import {
  addDirectHostFromSettings,
  openClientHostSettings,
  removeCurrentHostFromSettings,
} from "../support/helpers/settings";

/** A password-protected daemon with a relay of its own: a loopback address cannot be shared. */
async function startSharedHost(serverId: string) {
  const password = "invite-link-password";
  const relay = await startLocalRelayBridge();
  const daemon = await startIsolatedHostDaemon(serverId, {
    environment: { ...process.env, PASEO_PASSWORD: password },
    mutableRelay: { enabled: true, endpoint: `127.0.0.1:${relay.port}` },
  }).catch(async (error: unknown) => {
    await relay.close();
    throw error;
  });
  return {
    daemon,
    address: { host: "127.0.0.1", port: daemon.port, password },
    async close(): Promise<void> {
      try {
        await daemon.close();
      } finally {
        await relay.close();
      }
    },
  };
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
      await expectSignedInAs(page, "Owner");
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
      await expectSignedInAs(page, "Owner");
      // The key this browser used before it switched accounts was given up, not left behind.
      await expect(
        page.getByTestId("devices-your-account-card").locator('[data-testid^="devices-device-"]'),
      ).toHaveCount(1);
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
      demoLink = onAppUnderTest(await createInviteLinkFor(page, "demo"));
    });

    await test.step("Cancel keeps the owner signed in and the invite unused", async () => {
      await reopenPairingLinkWithSavedHosts(page, demoLink);
      await expectReplaceLoginQuestion(page, daemon);
      await cancelHostConfirmation(page);
      await expectAppRoute(page, PAIRING_LANDING_ROUTE);
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "Owner");
      await expectPendingInviteFor(page, "demo", "Collaborator");
      expect(await listPendingInvitees(daemon)).toEqual(["demo"]);
    });

    await test.step("Replace login switches to demo", async () => {
      await reopenPairingLinkWithSavedHosts(page, demoLink);
      await expectReplaceLoginQuestion(page, daemon);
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
