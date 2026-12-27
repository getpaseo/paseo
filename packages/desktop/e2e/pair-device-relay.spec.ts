import { test } from "../../app/e2e/support/fixtures";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../../app/e2e/support/helpers/isolated-host-daemon";
import { reloadPreservingHostRegistry } from "../../app/e2e/support/helpers/hosts";
import {
  closePairOrInviteSheet,
  enableRelayInPairOrInvite,
  expectDaemonPidUnchanged,
  expectEnableRelayFailure,
  expectPairingOffer,
  expectRelayOffInPairOrInvite,
  expectNoAddressToShare,
  expectHostHasNoInvitations,
  observeDaemonConfigWrites,
  observePairingOfferRequests,
  openConnectAnotherDevice,
  prepareLocalPairingHost,
  selectDevicesHost,
} from "../../app/e2e/support/helpers/pair-device";

test.describe("local device relay pairing", () => {
  let relayOffDaemon: IsolatedHostDaemon;
  let relayEnableDaemon: IsolatedHostDaemon;
  let relayOverrideDaemon: IsolatedHostDaemon;
  let relayEnabledDaemon: IsolatedHostDaemon;
  let invalidRelayDaemon: IsolatedHostDaemon;

  test.beforeAll(async () => {
    [
      relayOffDaemon,
      relayEnableDaemon,
      relayOverrideDaemon,
      relayEnabledDaemon,
      invalidRelayDaemon,
    ] = await Promise.all([
      startIsolatedHostDaemon("pair-device-relay-off", {
        mutableRelay: { enabled: false },
      }),
      startIsolatedHostDaemon("pair-device-relay-enable", {
        mutableRelay: { enabled: false },
      }),
      startIsolatedHostDaemon("pair-device-relay-override"),
      startIsolatedHostDaemon("pair-device-relay-enabled", {
        mutableRelay: { enabled: true },
      }),
      startIsolatedHostDaemon("pair-device-relay-invalid", {
        mutableRelay: { enabled: false, endpoint: "invalid-endpoint" },
      }),
    ]);
  });

  test.afterAll(async () => {
    await Promise.all([
      relayOffDaemon.close(),
      relayEnableDaemon.close(),
      relayOverrideDaemon.close(),
      relayEnabledDaemon.close(),
      invalidRelayDaemon.close(),
    ]);
  });

  test("offers to turn relay on and creates no invite when closed", async ({ page }) => {
    await prepareLocalPairingHost(page, relayOffDaemon);
    await openConnectAnotherDevice(page);
    await expectRelayOffInPairOrInvite(page);
    await closePairOrInviteSheet(page);
    await expectHostHasNoInvitations(relayOffDaemon);
    await openConnectAnotherDevice(page);
    await expectRelayOffInPairOrInvite(page);
  });

  test("invites through the selected remote host", async ({ page }) => {
    await prepareLocalPairingHost(page, relayOffDaemon, [
      {
        serverId: relayEnabledDaemon.serverId,
        label: "Remote pairing host",
        endpoint: `127.0.0.1:${relayEnabledDaemon.port}`,
      },
    ]);
    await selectDevicesHost(page, relayEnabledDaemon.serverId);
    await openConnectAnotherDevice(page);
    await expectPairingOffer(page, relayEnabledDaemon);
    await closePairOrInviteSheet(page);
  });

  test("turns relay on live and invites again after reload", async ({ page }) => {
    const daemonPid = relayEnableDaemon.getPid();
    await prepareLocalPairingHost(page, relayEnableDaemon);
    await openConnectAnotherDevice(page);
    await enableRelayInPairOrInvite(page);
    await expectPairingOffer(page, relayEnableDaemon);
    expectDaemonPidUnchanged(daemonPid, relayEnableDaemon.getPid());
    await closePairOrInviteSheet(page);
    await reloadPreservingHostRegistry(page);
    await openConnectAnotherDevice(page);
    await expectPairingOffer(page, relayEnableDaemon);
    await closePairOrInviteSheet(page);
  });

  test("keeps relay actionable when a launch override rejects enable", async ({ page }) => {
    const configWrites = observeDaemonConfigWrites(page, relayOverrideDaemon);
    await prepareLocalPairingHost(page, relayOverrideDaemon);
    await openConnectAnotherDevice(page);
    await expectRelayOffInPairOrInvite(page);
    await expectEnableRelayFailure(page, configWrites);
    await expectEnableRelayFailure(page, configWrites);
  });

  test("keeps relay actionable when relay transport startup fails", async ({ page }) => {
    const configWrites = observeDaemonConfigWrites(page, invalidRelayDaemon);
    await prepareLocalPairingHost(page, invalidRelayDaemon);
    await openConnectAnotherDevice(page);
    await expectRelayOffInPairOrInvite(page);
    await expectEnableRelayFailure(page, configWrites, "Invalid host:port");
    await expectEnableRelayFailure(page, configWrites, "Invalid host:port");
  });

  test("invites immediately when relay is already enabled", async ({ page }) => {
    await prepareLocalPairingHost(page, relayEnabledDaemon);
    await openConnectAnotherDevice(page);
    await expectPairingOffer(page, relayEnabledDaemon);
    await closePairOrInviteSheet(page);
  });

  test("offers no invite when the host cannot report an address", async ({
    page,
    relayConfigOutdatedDaemon,
  }) => {
    const expectNoUnsupportedRequest = observePairingOfferRequests(page, relayConfigOutdatedDaemon);
    await prepareLocalPairingHost(page, relayConfigOutdatedDaemon);
    await openConnectAnotherDevice(page);
    await expectNoAddressToShare(page);
    expectNoUnsupportedRequest();
  });
});
