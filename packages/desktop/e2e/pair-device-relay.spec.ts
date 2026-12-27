import { test } from "../../app/e2e/support/fixtures";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../../app/e2e/support/helpers/isolated-host-daemon";
import { reloadPreservingHostRegistry } from "../../app/e2e/support/helpers/hosts";
import {
  breakSavedRelayAddress,
  closePairOrInviteSheet,
  enableRelayInPairOrInvite,
  expectDaemonPidUnchanged,
  expectEnableRelayFailure,
  expectHostCannotReachRelay,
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
  let unreachableRelayDaemon: IsolatedHostDaemon;

  test.beforeAll(async () => {
    [
      relayOffDaemon,
      relayEnableDaemon,
      relayOverrideDaemon,
      relayEnabledDaemon,
      unreachableRelayDaemon,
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
      startIsolatedHostDaemon("pair-device-relay-unreachable", {
        // Nothing listens on the discard port.
        mutableRelay: { enabled: false, endpoint: "127.0.0.1:9" },
      }),
    ]);
  });

  test.afterAll(async () => {
    await Promise.all([
      relayOffDaemon.close(),
      relayEnableDaemon.close(),
      relayOverrideDaemon.close(),
      relayEnabledDaemon.close(),
      unreachableRelayDaemon.close(),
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
    const launchOverrideError =
      "Relay is set by PASEO_RELAY_ENABLED. Remove it and restart the daemon to change it here.";
    const configWrites = observeDaemonConfigWrites(page, relayOverrideDaemon);
    await prepareLocalPairingHost(page, relayOverrideDaemon);
    await openConnectAnotherDevice(page);
    await expectRelayOffInPairOrInvite(page);
    await expectEnableRelayFailure(page, configWrites, launchOverrideError);
    await expectEnableRelayFailure(page, configWrites, launchOverrideError);
  });

  test("keeps relay actionable after a failed save, and turns on a relay it cannot reach", async ({
    page,
  }) => {
    const configWrites = observeDaemonConfigWrites(page, unreachableRelayDaemon);
    await prepareLocalPairingHost(page, unreachableRelayDaemon);
    await openConnectAnotherDevice(page);
    await expectRelayOffInPairOrInvite(page);

    await test.step("the host cannot save the change", async () => {
      const restoreConfig = await breakSavedRelayAddress(unreachableRelayDaemon);
      const saveError = "daemon.relay.endpoint: Port must be between 1 and 65535";
      await expectEnableRelayFailure(page, configWrites, saveError);
      await expectEnableRelayFailure(page, configWrites, saveError);
      await restoreConfig();
    });

    await test.step("the relay is saved on even though its transport cannot connect", async () => {
      await enableRelayInPairOrInvite(page);
      await expectPairingOffer(page, unreachableRelayDaemon);
      await expectHostCannotReachRelay(unreachableRelayDaemon, "ECONNREFUSED");
      await closePairOrInviteSheet(page);
    });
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
