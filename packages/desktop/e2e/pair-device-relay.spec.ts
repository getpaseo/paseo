import { expect } from "@playwright/test";
import { test } from "../../app/e2e/support/fixtures";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../../app/e2e/support/helpers/isolated-host-daemon";
import { reloadPreservingHostRegistry } from "../../app/e2e/support/helpers/hosts";
import { selectSettingsHost } from "../../app/e2e/support/helpers/settings";
import {
  cancelPairOrInviteSheet,
  closePairOrInviteSheet,
  createInviteForMyDevice,
  enableRelayInPairOrInvite,
  expectEnableRelayFailure,
  expectRelayOffInPairOrInvite,
  openPairOrInviteSheet,
  prepareLocalPairingHost,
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

  test("offers no invite while relay is off, and still none after closing the sheet", async ({
    page,
  }) => {
    await prepareLocalPairingHost(page, relayOffDaemon);
    await openPairOrInviteSheet(page);
    await expectRelayOffInPairOrInvite(page);
    await cancelPairOrInviteSheet(page);
    await openPairOrInviteSheet(page);
    await expectRelayOffInPairOrInvite(page);
  });

  test("creates an invite for a host whose relay is already on", async ({ page }) => {
    await prepareLocalPairingHost(page, relayEnabledDaemon);
    await openPairOrInviteSheet(page);
    await createInviteForMyDevice(page);
  });

  test("creates an invite through the selected remote host", async ({ page }) => {
    await prepareLocalPairingHost(page, relayOffDaemon, [
      {
        serverId: relayEnabledDaemon.serverId,
        label: "Remote pairing host",
        endpoint: `127.0.0.1:${relayEnabledDaemon.port}`,
      },
    ]);
    await selectSettingsHost(page, relayEnabledDaemon.serverId);
    await openPairOrInviteSheet(page);
    await createInviteForMyDevice(page);
  });

  test("turns relay on live and keeps it on after reload", async ({ page }) => {
    const daemonPid = relayEnableDaemon.getPid();
    await prepareLocalPairingHost(page, relayEnableDaemon);
    await openPairOrInviteSheet(page);
    await enableRelayInPairOrInvite(page);
    await createInviteForMyDevice(page);
    expect(relayEnableDaemon.getPid()).toBe(daemonPid);
    await closePairOrInviteSheet(page);
    await reloadPreservingHostRegistry(page);
    await openPairOrInviteSheet(page);
    // The saved relay setting, not a default host, answers: a host with relay off would offer no invite.
    await createInviteForMyDevice(page);
  });

  test("keeps Enable relay actionable when a launch override rejects it", async ({ page }) => {
    await prepareLocalPairingHost(page, relayOverrideDaemon);
    await openPairOrInviteSheet(page);
    await expectEnableRelayFailure(page);
    await expectEnableRelayFailure(page);
  });

  test("keeps Enable relay actionable when relay transport startup fails", async ({ page }) => {
    await prepareLocalPairingHost(page, invalidRelayDaemon);
    await openPairOrInviteSheet(page);
    await expectEnableRelayFailure(page, "Invalid host:port");
    await expectEnableRelayFailure(page, "Invalid host:port");
  });
});
