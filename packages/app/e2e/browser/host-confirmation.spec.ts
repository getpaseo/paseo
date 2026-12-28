import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { test, expect } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { expectAppRoute } from "../support/helpers/route-assertions";
import {
  cancelHostConfirmation,
  connectToConfirmedHost,
  expectHostConfirmationFor,
  expectHostIdentityChangedWarning,
  expectHostInHostPicker,
  hostConfirmation,
  keyFingerprintOf,
  openPairingLink,
  PAIRING_LANDING_ROUTE,
  reopenPairingLinkWithSavedHosts,
  replaceHostIdentity,
} from "../support/helpers/host-confirmation";
import { expectPairingSheetClosed } from "../support/helpers/opened-link";
import { pairingLinkFor, startRelayHost } from "../support/helpers/relay-host";

test("a pairing link asks before saving a host and reconnects without asking again", async ({
  page,
}) => {
  const host = await startRelayHost("link-confirmation");
  const { serverId } = host.daemon;
  const asked = { serverId, relayEndpoint: host.relayEndpoint };
  const home = buildNewWorkspaceRoute({ serverId });

  try {
    const link = await pairingLinkFor(host.daemon);

    await test.step("Cancel saves nothing and stays on the page", async () => {
      await openPairingLink(page, link);
      await expectHostConfirmationFor(page, asked);
      await cancelHostConfirmation(page);
      await expectPairingSheetClosed(page);
      await expectAppRoute(page, PAIRING_LANDING_ROUTE);
      await expectHostInHostPicker(page, serverId, "not listed");
    });

    await test.step("Connect saves the host and opens a project", async () => {
      await openPairingLink(page, link);
      await expectHostConfirmationFor(page, asked);
      await connectToConfirmedHost(page);
      await expectAppRoute(page, home, { timeout: 30_000 });
      await openSettings(page);
      await expectHostInHostPicker(page, serverId, "listed");
    });

    await test.step("reopening the saved host link connects without asking", async () => {
      await reopenPairingLinkWithSavedHosts(page, link);
      await expectAppRoute(page, home, { timeout: 30_000 });
      await expect(hostConfirmation(page)).toHaveCount(0);
    });
  } finally {
    await host.close();
  }
});

test("a pairing link with a different key for a saved host warns before replacing its identity", async ({
  page,
}) => {
  // The same server id from a new home: a daemon with a different key.
  const saved = await startRelayHost("link-rotation");
  const rotated = await startRelayHost("link-rotation").catch(async (error: unknown) => {
    await saved.close();
    throw error;
  });
  const { serverId } = saved.daemon;
  const home = buildNewWorkspaceRoute({ serverId });

  try {
    const savedLink = await pairingLinkFor(saved.daemon);
    const rotatedLink = await pairingLinkFor(rotated.daemon);

    await test.step("save the host", async () => {
      await openPairingLink(page, savedLink);
      await expectHostConfirmationFor(page, { serverId, relayEndpoint: saved.relayEndpoint });
      await connectToConfirmedHost(page);
      await expectAppRoute(page, home, { timeout: 30_000 });
    });

    const warning = {
      savedHost: serverId,
      savedKey: keyFingerprintOf(savedLink),
      newKey: keyFingerprintOf(rotatedLink),
      relayEndpoint: rotated.relayEndpoint,
    };

    await test.step("Cancel keeps the saved identity", async () => {
      await reopenPairingLinkWithSavedHosts(page, rotatedLink);
      await expectHostIdentityChangedWarning(page, warning);
      await cancelHostConfirmation(page);
      await expectPairingSheetClosed(page);
      await expectAppRoute(page, PAIRING_LANDING_ROUTE);
    });

    await test.step("Replace host identity saves the new key", async () => {
      await reopenPairingLinkWithSavedHosts(page, rotatedLink);
      await expectHostIdentityChangedWarning(page, warning);
      await replaceHostIdentity(page);
      await expectAppRoute(page, home, { timeout: 30_000 });
    });

    await test.step("the new key is now the saved identity", async () => {
      await reopenPairingLinkWithSavedHosts(page, rotatedLink);
      await expectAppRoute(page, home, { timeout: 30_000 });
      await expect(hostConfirmation(page)).toHaveCount(0);
    });
  } finally {
    try {
      await rotated.close();
    } finally {
      await saved.close();
    }
  }
});
