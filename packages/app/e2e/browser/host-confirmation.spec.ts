import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { test, expect } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { expectAppRoute } from "../support/helpers/route-assertions";
import {
  buildPairingLink,
  cancelHostConfirmation,
  connectToConfirmedHost,
  expectHostConfirmationFor,
  expectHostIdentityChangedWarning,
  expectHostInHostPicker,
  hostConfirmation,
  openPairingLink,
  PAIRING_LANDING_ROUTE,
  reopenPairingLinkWithSavedHosts,
  replaceHostIdentity,
  type LinkedHost,
} from "../support/helpers/host-confirmation";

// An unreachable relay: the link saves the host without connecting first.
const linkedHost: LinkedHost = {
  serverId: "srv_link_confirmation",
  relayEndpoint: "127.0.0.1:59998",
  daemonPublicKeyB64: "bGlua0NvbmZpcm1hdGlvbktleQ",
};

test("a pairing link asks before saving a host and reconnects without asking again", async ({
  page,
}) => {
  const link = buildPairingLink(linkedHost);

  const expectedHomeRoute = buildNewWorkspaceRoute({ serverId: linkedHost.serverId });

  await test.step("Cancel saves nothing and stays on the page", async () => {
    await openPairingLink(page, link);
    await expectHostConfirmationFor(page, linkedHost);
    await cancelHostConfirmation(page);
    await expectAppRoute(page, PAIRING_LANDING_ROUTE);
    await expectHostInHostPicker(page, linkedHost.serverId, "not listed");
  });

  await test.step("Connect saves the host and opens a project", async () => {
    await openPairingLink(page, link);
    await expectHostConfirmationFor(page, linkedHost);
    await connectToConfirmedHost(page);
    await expectAppRoute(page, expectedHomeRoute);
    await openSettings(page);
    await expectHostInHostPicker(page, linkedHost.serverId, "listed");
  });

  await test.step("reopening the saved host link connects without asking", async () => {
    await reopenPairingLinkWithSavedHosts(page, link);
    await expectAppRoute(page, expectedHomeRoute, { timeout: 30_000 });
    await expect(hostConfirmation(page)).toHaveCount(0);
  });
});

test("a pairing link with a different key for a saved host warns before replacing its identity", async ({
  page,
}) => {
  const rotatedHost: LinkedHost = {
    ...linkedHost,
    daemonPublicKeyB64: "cm90YXRlZEhvc3RJZGVudGl0eQ",
  };
  const rotatedLink = buildPairingLink(rotatedHost);
  const warning = {
    savedHost: linkedHost.serverId,
    savedKey: "bGlu a0Nv … lvbk tleQ",
    newKey: "cm90 YXRl … VudG l0eQ",
    relayEndpoint: linkedHost.relayEndpoint,
  };

  const expectedHomeRoute = buildNewWorkspaceRoute({ serverId: linkedHost.serverId });

  await test.step("save the host", async () => {
    await openPairingLink(page, buildPairingLink(linkedHost));
    await expectHostConfirmationFor(page, linkedHost);
    await connectToConfirmedHost(page);
    await expectAppRoute(page, expectedHomeRoute);
  });

  await test.step("Cancel keeps the saved identity", async () => {
    await reopenPairingLinkWithSavedHosts(page, rotatedLink);
    await expectHostIdentityChangedWarning(page, warning);
    await cancelHostConfirmation(page);
    await expectAppRoute(page, PAIRING_LANDING_ROUTE);
  });

  await test.step("Replace host identity saves the new key", async () => {
    await reopenPairingLinkWithSavedHosts(page, rotatedLink);
    await expectHostIdentityChangedWarning(page, warning);
    await replaceHostIdentity(page);
    await expectAppRoute(page, expectedHomeRoute);
  });

  await test.step("the new key is now the saved identity", async () => {
    await reopenPairingLinkWithSavedHosts(page, rotatedLink);
    await expectAppRoute(page, expectedHomeRoute, { timeout: 30_000 });
    await expect(hostConfirmation(page)).toHaveCount(0);
  });
});
