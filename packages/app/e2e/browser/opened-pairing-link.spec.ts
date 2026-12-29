import { expect } from "@playwright/test";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import {
  buildPairingLink,
  connectToConfirmedHost,
  expectHostInHostPicker,
  expectReplaceLoginQuestion,
  openPairingLink,
  PAIRING_LANDING_ROUTE,
  reopenPairingLinkWithSavedHosts,
  replaceLogin,
} from "../support/helpers/host-confirmation";
import {
  cancelOpenedLink,
  expectPairingSheetClosed,
  expectPairingSheetFor,
  startSilentRelay,
} from "../support/helpers/opened-link";
import { renameHostFromSettings } from "../support/helpers/hosts";
import { expectInviteRefused } from "../support/helpers/paste-invite";
import { inviteLinkFor, pairingLinkFor, startRelayHost } from "../support/helpers/relay-host";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { openClientHostSettings } from "../support/helpers/settings";

test("an opened link asks a protected host's password, and says when its invite is spent", async ({
  page,
}) => {
  const password = "opened-link-password";
  const host = await startRelayHost("opened-link-protected", { password });
  const { serverId } = host.daemon;
  const home = buildNewWorkspaceRoute({ serverId });
  const savedLabel = "Studio Mac";

  try {
    await test.step("a link without a login asks for the host's password", async () => {
      const link = await pairingLinkFor(host.daemon);
      await openPairingLink(page, link);
      await connectToConfirmedHost(page);
      await expectPairingSheetFor(page, link);
      await page.getByTestId("pair-link-password-input").fill(password);
      await page.getByTestId("pair-link-submit").click();
      await expectAppRoute(page, home, { timeout: 30_000 });
      await expectPairingSheetClosed(page);
    });

    await test.step("the saved host is renamed", async () => {
      await openSettings(page);
      await openClientHostSettings(page, serverId);
      await renameHostFromSettings(page, savedLabel);
    });

    const inviteLink = await inviteLinkFor(host.daemon, "demo");

    await test.step("an invite link signs in once confirmed", async () => {
      await reopenPairingLinkWithSavedHosts(page, inviteLink);
      await expectReplaceLoginQuestion(page, savedLabel);
      await replaceLogin(page);
      await expectAppRoute(page, home, { timeout: 30_000 });
    });

    await test.step("the same link again is refused in the sheet", async () => {
      await reopenPairingLinkWithSavedHosts(page, inviteLink);
      await expectReplaceLoginQuestion(page, savedLabel);
      await replaceLogin(page);
      await expectInviteRefused(page, "Invite already used");
      await expectPairingSheetFor(page, inviteLink);
      await expect(page.getByTestId("app-toast")).toHaveCount(0);
      await cancelOpenedLink(page);
      await expectAppRoute(page, PAIRING_LANDING_ROUTE);
    });
  } finally {
    await host.close();
  }
});

test("an opened link to an unreachable host saves nothing and can be retried", async ({ page }) => {
  const host = await startRelayHost("opened-link-offline");
  const { serverId } = host.daemon;

  try {
    const link = await pairingLinkFor(host.daemon);
    await host.takeRelayDown();

    await test.step("the sheet keeps the link and says why", async () => {
      await openPairingLink(page, link);
      await connectToConfirmedHost(page);
      const error = page.getByTestId("pair-link-field-error");
      await expect(error).toContainText(
        "Couldn't connect to the relay. Check your connection or try another network.",
        { timeout: 30_000 },
      );
      await expect(error).toContainText("Details: Transport closed");
      await expectPairingSheetFor(page, link);
      await expect(page.getByTestId("app-toast")).toHaveCount(0);
    });

    await test.step("closing it saves no host", async () => {
      await cancelOpenedLink(page);
      await expectHostInHostPicker(page, serverId, "not listed");
    });

    await test.step("Pair tries the link again once the host is back", async () => {
      await reopenPairingLinkWithSavedHosts(page, link);
      await connectToConfirmedHost(page);
      await expect(page.getByTestId("pair-link-field-error")).toBeVisible({ timeout: 30_000 });
      await host.bringRelayBack();
      await page.getByTestId("pair-link-submit").click();
      await expectAppRoute(page, buildNewWorkspaceRoute({ serverId }), { timeout: 30_000 });
      await expectPairingSheetClosed(page);
    });
  } finally {
    await host.close();
  }
});

test("a second link opened in the same tab cancels the one still connecting", async ({ page }) => {
  const silent = await startSilentRelay();
  const slowHost = {
    serverId: "srv_opened_link_slow",
    relayEndpoint: silent.endpoint,
    daemonPublicKeyB64: Buffer.alloc(32, 1).toString("base64"),
  };
  const next = await startRelayHost("opened-link-next").catch(async (error: unknown) => {
    await silent.close();
    throw error;
  });

  try {
    const slowLink = buildPairingLink(slowHost);
    const nextLink = await pairingLinkFor(next.daemon);

    await test.step("the first link is still connecting", async () => {
      await page.clock.install();
      await openPairingLink(page, slowLink);
      await connectToConfirmedHost(page);
      await silent.dialed;
      // The app gives a relay 10 seconds. Stopping its clock means only a cancel can hang up.
      await page.clock.pauseAt(Date.now() + 1_000);
      await expectPairingSheetFor(page, slowLink);
      await expect(page.getByTestId("pair-link-submit")).toBeDisabled();
      // The password asked for next must belong to the link on screen.
      await expect(page.getByTestId("pair-link-input")).not.toBeEditable();
    });

    await test.step("the second link takes over and connects", async () => {
      expect(silent.isFirstConnectionOpen()).toBe(true);
      await page.goto(nextLink);
      await expect.poll(() => silent.isFirstConnectionOpen()).toBe(false);
      await page.clock.resume();
      await expectPairingSheetFor(page, nextLink);
      await connectToConfirmedHost(page);
      await expectAppRoute(page, buildNewWorkspaceRoute({ serverId: next.daemon.serverId }), {
        timeout: 30_000,
      });
      await expectPairingSheetClosed(page);
    });

    await test.step("the first host was never saved", async () => {
      await openSettings(page);
      await expectHostInHostPicker(page, slowHost.serverId, "not listed");
    });
  } finally {
    try {
      await next.close();
    } finally {
      await silent.close();
    }
  }
});
