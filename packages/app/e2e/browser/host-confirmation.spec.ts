import { hostname } from "node:os";
import { formatDaemonKeyFingerprint } from "@/utils/daemon-key-fingerprint";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { test, expect } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { pairingLinkWithoutInvite } from "../support/helpers/host-access-cli";
import {
  cancelHostConfirmation,
  connectToConfirmedHost,
  expectHostConfirmationFor,
  expectHostIdentityChangedWarning,
  expectHostInHostPicker,
  hostConfirmation,
  openPairingLink,
  reopenPairingLinkWithSavedHosts,
  replaceHostIdentity,
} from "../support/helpers/host-confirmation";
import { startRelayedHost, startRelayedHostPair } from "../support/helpers/relayed-host";

test("a pairing link asks before saving a host and reconnects without asking again", async ({
  page,
}) => {
  const relayed = await startRelayedHost("link-confirmation");
  try {
    const { path: link, host: linkedHost } = await pairingLinkWithoutInvite(relayed.daemon);
    const expectedHomeRoute = buildNewWorkspaceRoute({ serverId: linkedHost.serverId });

    await test.step("Cancel saves nothing and stays on the page", async () => {
      await openPairingLink(page, link);
      await expectHostConfirmationFor(page, linkedHost);
      await cancelHostConfirmation(page);
      await expectAppRoute(page, "/settings/general");
      await expectHostInHostPicker(page, linkedHost.serverId, "not listed");
    });

    await test.step("Connect saves the host and opens a project", async () => {
      await openPairingLink(page, link);
      await expectHostConfirmationFor(page, linkedHost);
      await connectToConfirmedHost(page);
      await expectAppRoute(page, expectedHomeRoute, { timeout: 30_000 });
      await openSettings(page);
      await expectHostInHostPicker(page, linkedHost.serverId, "listed");
    });

    await test.step("reopening the saved host link connects without asking", async () => {
      await reopenPairingLinkWithSavedHosts(page, link);
      await expectAppRoute(page, expectedHomeRoute, { timeout: 30_000 });
      await expect(hostConfirmation(page)).toHaveCount(0);
    });
  } finally {
    await relayed.close();
  }
});

test("a pairing link with a different key for a saved host warns before replacing its identity", async ({
  page,
}) => {
  // The same host id served by a daemon with its own key, as after a reinstall.
  const hosts = await startRelayedHostPair(["link-identity", "link-identity"]);
  const { first: original, second: reinstalled } = hosts;
  try {
    const saved = await pairingLinkWithoutInvite(original.daemon);
    const rotated = await pairingLinkWithoutInvite(reinstalled.daemon);
    const warning = {
      // A connected host is saved under the name it reports, which these daemons suffix with their id.
      savedHost: `${hostname()} (link-identity)`,
      savedKey: formatDaemonKeyFingerprint(saved.host.daemonPublicKeyB64),
      newKey: formatDaemonKeyFingerprint(rotated.host.daemonPublicKeyB64),
      relayEndpoint: rotated.host.relayEndpoint,
    };
    const expectedHomeRoute = buildNewWorkspaceRoute({ serverId: saved.host.serverId });

    await test.step("save the host", async () => {
      await openPairingLink(page, saved.path);
      await expectHostConfirmationFor(page, saved.host);
      await connectToConfirmedHost(page);
      await expectAppRoute(page, expectedHomeRoute, { timeout: 30_000 });
    });

    await test.step("Cancel keeps the saved identity", async () => {
      await reopenPairingLinkWithSavedHosts(page, rotated.path);
      await expectHostIdentityChangedWarning(page, warning);
      await cancelHostConfirmation(page);
      await expectAppRoute(page, "/settings/general");
    });

    await test.step("Replace host identity saves the new key", async () => {
      await reopenPairingLinkWithSavedHosts(page, rotated.path);
      await expectHostIdentityChangedWarning(page, warning);
      await replaceHostIdentity(page);
      await expectAppRoute(page, expectedHomeRoute, { timeout: 30_000 });
    });

    await test.step("the new key is now the saved identity", async () => {
      await reopenPairingLinkWithSavedHosts(page, rotated.path);
      await expectAppRoute(page, expectedHomeRoute, { timeout: 30_000 });
      await expect(hostConfirmation(page)).toHaveCount(0);
    });
  } finally {
    await hosts.close();
  }
});
