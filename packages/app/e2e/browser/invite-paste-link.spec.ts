import { expect } from "@playwright/test";
import { startLocalRelayBridge } from "../../../server/src/server/test-utils/local-relay";
import { test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  confirmNewRouteToHost,
  createInviteLinkFor,
  expectInviteRefused,
  expectPastedLinkAccepted,
  expectSignedInAs,
  openHostDevices,
  openPasteLink,
  submitPastedLink,
} from "../support/helpers/paste-invite";
import {
  addDirectHostFromSettings,
  openClientHostSettings,
  removeCurrentHostFromSettings,
} from "../support/helpers/settings";

test("an already paired device switches accounts by pasting invite links", async ({ page }) => {
  const password = "invite-paste-password";
  // Invites are shareable over the relay; a loopback address is not.
  const relay = await startLocalRelayBridge();
  const daemon = await startIsolatedHostDaemon("invite-paste-link", {
    environment: { ...process.env, PASEO_PASSWORD: password },
    mutableRelay: { enabled: true, endpoint: `127.0.0.1:${relay.port}` },
  }).catch(async (error: unknown) => {
    await relay.close();
    throw error;
  });
  const address = { host: "127.0.0.1", port: daemon.port, password };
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
    });

    await test.step("pastes the demo invite and becomes demo at once", async () => {
      await openPasteLink(page);
      await submitPastedLink(page, demoLink);
      await confirmNewRouteToHost(page);
      await expectPastedLinkAccepted(page);
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "demo");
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
    try {
      await daemon.close();
    } finally {
      await relay.close();
    }
  }
});
