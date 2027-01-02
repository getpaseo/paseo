import { createHostClient } from "@getpaseo/client/node";
import { expect } from "@playwright/test";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import {
  addDirectHostFromSettings,
  openSettingsHostSection,
  expectDaemonPagesUnavailable,
  expectHostConnectionPage,
  pressSettingsHost,
  selectSettingsHost,
} from "../support/helpers/settings";
import { test } from "../support/fixtures";
import { closeRelayPairing, openRelayPairingFromSetup } from "../support/helpers/onboarding";
import { startTailscaleTestDaemon } from "../support/helpers/tailscale-daemon";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  cancelRelayServer,
  cancelTurnOffRelay,
  confirmTurnOffRelay,
  connectPhoneOverRelay,
  enterCustomRelay,
  expectDefaultRelayPicked,
  expectDisconnectedByRelayTurnOff,
  expectPairingLinkUses,
  expectPhoneConnected,
  expectRelay,
  expectRelayLockedOff,
  expectRelayLockedOffInPairOrInvite,
  expectRelayServerDisconnects,
  expectRelayServerDisconnectsNobody,
  expectTurnOffRelayLists,
  expectTurnOffRelayWarnsThisDevice,
  openDevicesPageOverRelay,
  openRelayServer,
  openTurnOffRelay,
  pickDefaultRelay,
  saveRelayServer,
  turnRelayOffAtOnce,
  turnRelayOn,
  type RelayPhone,
} from "../support/helpers/relay-controls";
import { startHostWithSpareRelays, startRelayHost } from "../support/helpers/relay-host";
import {
  expectPairingOffer,
  cancelTailscaleTurnOff,
  confirmTailscaleTurnOff,
  connectThroughTailscale,
  disableTailscale,
  enableTailscale,
  expectTailscaleAddress,
  expectTailscaleAvailable,
  expectTailscaleRowLoadsOn,
  expectTailscaleUnavailable,
  observeDaemonStatusPolling,
  openSetupMobileStep,
  refreshTailscaleAvailability,
  slowConnectionToHost,
  expandWaysToConnect,
  expectTailscaleUpdateRequired,
  expectWaysToConnectFolded,
  foldWaysToConnect,
  expectCompletePairingQr,
  expectConnectedClientRow,
  expandConnectedClientRow,
  expectCollaboratorRoleDetails,
  expectOwnerRoleDetails,
  expectInviteSomeoneHidden,
  expectInviteSomeoneVisible,
  fillInviteSomeone,
  expectInviteFormReady,
  expectPendingInviteFor,
  expectOwnPendingInvite,
  revokeOwnPendingInvite,
  expectHostHasNoInvitations,
  closePairOrInviteSheet,
  submitInvite,
  enableRelayInPairOrInvite,
  expectRelayOffInPairOrInvite,
  openDevicesPage,
  openPasswordStepOfPairing,
  openRelayPairing,
  goBackInSheet,
  expectPairingSaysPasswordProtected,
  openConnectAnotherDevice,
  openInviteSomeone,
  preparePairingHost,
} from "../support/helpers/pair-device";
import {
  cancelAccessControlSheet,
  cancelHostPasswordSheet,
  cancelSignOut,
  changeAccessFromHostCli,
  changeHostPasswordAcrossDisconnect,
  confirmEnableAccessControl,
  confirmHostPasswordRemoval,
  confirmRequireRelayInvites,
  confirmSignOut,
  connectInvitedDevice,
  disableAccessControl,
  enableAccessControl,
  expectAccessControl,
  expectConnection,
  expectNoConnection,
  expectRelayInvitesOffer,
  expectAccessControlSheetSays,
  expectDevicesPageOnline,
  expectDevicesPageStayedMountedOffline,
  expectDisconnectedByAccessControl,
  expectDisconnectedConnection,
  expectDisconnectedByPassword,
  expectDisconnectedBySignOut,
  expectEditProfileClosed,
  expectHostPassword,
  expectHostPasswordSheetClosed,
  expectSettingHostPassword,
  expandPerson,
  expectNoAccessControlSheet,
  expectNoDevices,
  expectNoSharedAccess,
  expectNoSharedAccessPeople,
  expectPersonListed,
  expectSheetLostConnection,
  expectNoRelayInvitesOffer,
  expectNoSignInAfterRemoval,
  expectOnlyOtherConnection,
  expectPasswordSheetOpensOnWhatItDoes,
  expectPasswordSheetSays,
  expectRemovalOpensHost,
  expectSignInAfterChange,
  expectSignInAfterRemoval,
  expectSignInStatus,
  expectSignOutError,
  expectSignOutHoldsStill,
  expectSignOutSaysOnly,
  expectSignOutSheetClosed,
  expectStaysSignedIn,
  expectThisDeviceListedOnce,
  expectToast,
  expectToConnectAgain,
  expectWrongHostPassword,
  holdAccessStatusRefresh,
  holdInviteCreate,
  holdInviteRefresh,
  holdPasswordChange,
  holdProfileUpdate,
  interceptSignOut,
  openAddDeviceForPerson,
  openEditProfile,
  openEnableAccessControl,
  openHostPasswordSheet,
  openRemovePerson,
  openRequireRelayInvites,
  openSignOutDevice,
  openTurnOffAccessControl,
  pressAgainInPlace,
  setHostPasswordFromAnotherDevice,
  signInMoreDevices,
  startRemovingHostPassword,
  submitEnableAccessControl,
  submitHostPasswordChange,
  submitNewHostPassword,
  submitProfileNameChange,
} from "../support/helpers/access-control";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { stripServerFeature } from "../support/helpers/server-features";

test("lists connected clients with scopes and creates a relay invite from Pair or invite", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-connected-clients", {
    mutableRelay: { enabled: true },
  });
  const viewer = createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: "cid_e2e_phone_viewer",
    clientType: "mobile",
    appVersion: "0.18.1",
    clientInfo: { name: "Test Phone", platform: "ios" },
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  try {
    await openDevicesPage(page, daemon);
    await expectConnectedClientRow(page, /^Chrome on /, "Full access");
    await expandConnectedClientRow(page, /^Chrome on /);
    const card = page.getByTestId("devices-connected-clients-card");
    await expect(card.getByText("IP address", { exact: true })).toBeVisible();
    await expect(card.getByText("127.0.0.1", { exact: true })).toBeVisible();
    await expect(card.getByText("access.manage", { exact: true })).toHaveCount(0);

    await viewer.connect();
    await expectConnectedClientRow(page, "Test Phone", "Read-only");
    await expandConnectedClientRow(page, "Test Phone");
    await expect(card.getByText("daemon.read", { exact: true })).toBeVisible();
    await expect(card.getByText("workspace.read", { exact: true })).toBeVisible();

    await openConnectAnotherDevice(page);
    await expectPairingOffer(page, daemon);
    await closePairOrInviteSheet(page);

    await test.step("keeps the pairing QR code inside its compact tile", async () => {
      await page.setViewportSize({ width: 320, height: 568 });
      await openConnectAnotherDevice(page);
      await expectPairingOffer(page, daemon);
      await expectCompletePairingQr(page);
    });
  } finally {
    await viewer.close();
    await daemon.close();
  }
});

test("hides Invite someone while access control is off, and shows honest role capabilities once on", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-open-invite", {
    mutableRelay: { enabled: true },
  });
  try {
    await preparePairingHost(page, daemon);
    await expectInviteSomeoneHidden(page);
    await expectNoSharedAccess(page);

    await enableAccessControl(page);
    await expectInviteSomeoneVisible(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await openInviteSomeone(page);
    const hostUserStatement = await expectCollaboratorRoleDetails(page);
    // On a phone the Collaborator host-user statement fits in view without scrolling.
    await expect(hostUserStatement).toBeInViewport({ ratio: 1 });

    await fillInviteSomeone(page, "Alex", "owner");
    await expectOwnerRoleDetails(page);
    await fillInviteSomeone(page, "Alex", "collaborator");
    await expectCollaboratorRoleDetails(page);
    await submitInvite(page);
    await expect(page.getByTestId("pair-or-invite-sheet")).toContainText("Invite Alex");
    await expect(page.getByTestId("pair-or-invite-share-hint")).toHaveText(
      "Alex can scan this with Paseo or open the link",
    );
    await expectPairingOffer(page, daemon);
    await closePairOrInviteSheet(page);
    await expectPendingInviteFor(page, "Alex", "Collaborator");

    await page.setViewportSize({ width: 1280, height: 720 });
    await disableAccessControl(page);
    await expectInviteSomeoneHidden(page);
    await expectPendingInviteFor(page, "Alex", "Collaborator");
  } finally {
    await daemon.close();
  }
});

test("lists a Connect another device invite under Your account on an open host, and revokes it there", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-own-invite", {
    mutableRelay: { enabled: true },
  });
  try {
    await preparePairingHost(page, daemon);
    await openConnectAnotherDevice(page);
    await expectPairingOffer(page, daemon);
    await closePairOrInviteSheet(page);
    await expectOwnPendingInvite(page);
    await revokeOwnPendingInvite(page);
    await expectHostHasNoInvitations(daemon);
  } finally {
    await daemon.close();
  }
});

/** A connection a host lets in only while it asks for nothing. */
function connectionWithoutSignIn(port: number, clientType: "mobile" | "cli" | "mcp", name = "") {
  return createHostClient(`127.0.0.1:${port}`, {
    clientId: `cid_e2e_without_sign_in_${clientType}_${name}`,
    clientType,
    ...(name ? { clientInfo: { name } } : {}),
    reconnect: { enabled: false },
  });
}

test("requires relay invites once, and a password leaves access control as it was", async ({
  page,
}) => {
  // One journey through every state of the host password takes most of the default minute.
  test.setTimeout(120_000);
  const daemon = await startIsolatedHostDaemon("pair-device-browser-access-control", {
    mutableRelay: { enabled: true },
  });
  const others = [
    connectionWithoutSignIn(daemon.port, "mobile", "Test Phone"),
    connectionWithoutSignIn(daemon.port, "cli"),
    connectionWithoutSignIn(daemon.port, "mcp"),
  ];
  try {
    await preparePairingHost(page, daemon);
    await expectAccessControl(page, "off");
    await expectSignInStatus(page, "No sign-in required");
    await test.step("Requiring relay invites signs this browser in", async () => {
      await openRequireRelayInvites(page);
      await expectAccessControlSheetSays(
        page,
        "This can't be undone. This device signs in as Owner.",
      );
      await expectSignInAfterChange(page, "No sign-in required on direct connections");
      await confirmRequireRelayInvites(page);
    });
    await expectSignInStatus(page, "No sign-in required on direct connections");
    await expectThisDeviceListedOnce(page);

    await Promise.all(others.map((other) => other.connect()));
    others.push(await connectInvitedDevice(daemon, { account: "Alex", device: "Alex's phone" }));
    await test.step("Turning access control on names who stays and every connection the host ends", async () => {
      await openEnableAccessControl(page);
      await expectAccessControlSheetSays(page, "You stay signed in.");
      await expectSignInAfterChange(page, "Invite required");
      await expectStaysSignedIn(page, [{ name: "Alex's phone", how: "Signed in as Alex" }]);
      await expectDisconnectedByAccessControl(page, ["Test Phone", "CLI", "MCP"]);
      await cancelAccessControlSheet(page);
      await expectOnlyOtherConnection(page, "Test Phone");
    });
    await test.step("Setting a password names the same connections, and ends them", async () => {
      await openHostPasswordSheet(page);
      await expectPasswordSheetSays(page, "Anyone with this password gets full control.");
      await expectDisconnectedByPassword(page, ["Test Phone", "CLI", "MCP"]);
      await submitNewHostPassword(page, "correct-horse-battery");
      await expectHostPasswordSheetClosed(page);
      await expectToast(page, "Host password set · 3 devices disconnected");
    });
    await expectHostPassword(page, "On");
    await expectAccessControl(page, "off");
    await expectSignInStatus(page, "Host password or invite required");
    await expectThisDeviceListedOnce(page);

    await test.step("Changing it asks for the right current password", async () => {
      await openHostPasswordSheet(page);
      await expectPasswordSheetSays(page, "Everyone using the current password is signed out.");
      await submitHostPasswordChange(page, { current: "wrong", next: "battery-staple" });
      await expectWrongHostPassword(page);
      await submitHostPasswordChange(page, {
        current: "correct-horse-battery",
        next: "battery-staple",
      });
      await expectHostPasswordSheetClosed(page);
      await expectToast(page, "Host password changed");
    });

    await test.step("Removing it says what a new device needs afterwards", async () => {
      await openHostPasswordSheet(page);
      await startRemovingHostPassword(page);
      await expectPasswordSheetSays(
        page,
        "Everyone using the password over the relay is signed out. You stay signed in.",
      );
      await expectSignInAfterRemoval(page, "No sign-in required on direct connections");
      await confirmHostPasswordRemoval(page, "wrong");
      await expectWrongHostPassword(page);
      await confirmHostPasswordRemoval(page, "battery-staple");
      await expectHostPasswordSheetClosed(page);
      await expectToast(page, "Host password removed");
    });
    await expectHostPassword(page, "Off");
    await expectAccessControl(page, "off");
    await expectSignInStatus(page, "No sign-in required on direct connections");
    await test.step("Turning access control off keeps the relay invite-only", async () => {
      await enableAccessControl(page);
      await expectSignInStatus(page, "Invite required");
      await openTurnOffAccessControl(page);
      await expectSignInAfterChange(page, "Invite required over the relay");
      await cancelAccessControlSheet(page);
      await expectAccessControl(page, "on");
      await disableAccessControl(page);
      await expectNoRelayInvitesOffer(page);
    });
    await test.step("A command that just finished is not said to be reconnecting", async () => {
      const command = connectionWithoutSignIn(daemon.port, "cli", "Finished command");
      await command.connect();
      await command.close();
      await openEnableAccessControl(page);
      await expectDisconnectedConnection(page, { name: "Finished command", how: "Local" });
      await cancelAccessControlSheet(page);
    });
    await enableAccessControl(page);
  } finally {
    await Promise.all(others.map((other) => other.close()));
    await daemon.close();
  }
});

test("signs out a device, then removes its person, saying what each needs to come back", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-sign-out", {
    mutableRelay: { enabled: true },
  });
  let phone: Awaited<ReturnType<typeof connectInvitedDevice>> | null = null;
  try {
    const gate = await installDaemonWebSocketGate(page, { port: daemon.port });
    await preparePairingHost(page, daemon);
    phone = await connectInvitedDevice(daemon, { account: "Alex", device: "Alex's phone" });
    await expandPerson(page, "Alex");

    await test.step("A host that lets everyone in cuts nobody off", async () => {
      await openRemovePerson(page, "Alex");
      await expectToConnectAgain(page, "remove-person", "No sign-in required");
      await expectDisconnectedBySignOut(page, "remove-person", []);
      await cancelSignOut(page, "remove-person");
    });

    await enableAccessControl(page);
    await test.step("A refused sign-out leaves the sheet open with the reason", async () => {
      await openSignOutDevice(page, "Alex's phone");
      await expectToConnectAgain(page, "sign-out-device", "Invite required");
      await expectDisconnectedBySignOut(page, "sign-out-device", ["Alex's phone"]);
      const refused = interceptSignOut(gate, "refuse");
      await confirmSignOut(page, "sign-out-device");
      await expectSignOutError(page, "The host refused");
      refused.remove();
      await cancelSignOut(page, "sign-out-device");
    });

    await test.step("The sheet holds still until the host answers", async () => {
      await openSignOutDevice(page, "Alex's phone");
      const held = interceptSignOut(gate, "hold");
      await expectSignOutHoldsStill(page, held);
      held.release();
      await expectSignOutSheetClosed(page, "sign-out-device");
      await expectNoDevices(page);
      await expect.poll(() => phone?.getConnectionState().status).not.toBe("connected");
    });

    await test.step("Removing the person takes them off the page", async () => {
      await openRemovePerson(page, "Alex");
      await expectDisconnectedBySignOut(page, "remove-person", []);
      await confirmSignOut(page, "remove-person");
      await expectSignOutSheetClosed(page, "remove-person");
      await expectNoSharedAccessPeople(page);
    });
  } finally {
    await phone?.close();
    await daemon.close();
  }
});

test("a sheet stays open and says so when the connection to the host is lost", async ({ page }) => {
  test.setTimeout(180_000);
  const daemon = await startIsolatedHostDaemon("pair-device-browser-sheet-offline", {
    mutableRelay: { enabled: true },
  });
  let phone: Awaited<ReturnType<typeof connectInvitedDevice>> | null = null;
  try {
    const gate = await installDaemonWebSocketGate(page, { port: daemon.port });
    await preparePairingHost(page, daemon);
    phone = await connectInvitedDevice(daemon, { account: "Alex", device: "Alex's phone" });
    // Enough devices that a sheet listing them all scrolls, on a phone and in a wide window.
    await signInMoreDevices(daemon, {
      account: "Alex",
      devices: Array.from({ length: 8 }, (_, index) => `Alex's tablet ${index + 1}`),
    });
    await expandPerson(page, "Alex");

    await test.step("Signing out a device, cut off before the host answers", async () => {
      await openSignOutDevice(page, "Alex's phone");
      const held = interceptSignOut(gate, "hold");
      await confirmSignOut(page, "sign-out-device");
      await held.waitForHeldRequest();
      await gate.drop();
      await expectSheetLostConnection(page, "sign-out-device");
      held.remove();
      gate.restore();
      await expectDevicesPageOnline(page);
      await confirmSignOut(page, "sign-out-device");
      await expectSignOutSheetClosed(page, "sign-out-device");
    });

    await test.step("Turning on access control on a phone while the host is away", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await openEnableAccessControl(page);
      await gate.drop();
      await gate.waitForBlockedConnection();
      await submitEnableAccessControl(page);
      await expectSheetLostConnection(page, "turn-on-access-control");
      gate.restore();
      await expectDevicesPageOnline(page);
      await expectAccessControl(page, "off");
      await pressAgainInPlace(page);
      await expectAccessControl(page, "on");
      await expectNoAccessControlSheet(page);
    });

    await test.step("A change applied before reconnect auto-closes the sheet once the host returns", async () => {
      await openTurnOffAccessControl(page);
      await gate.drop();
      await gate.waitForBlockedConnection();
      await page.getByRole("button", { name: "Turn off", exact: true }).click();
      await expectSheetLostConnection(page, "turn-off-access-control");
      await changeAccessFromHostCli(daemon, "disable");
      gate.restore();
      await expectDevicesPageOnline(page);
      await expectNoAccessControlSheet(page);
      await expectAccessControl(page, "off");
      await enableAccessControl(page);
    });

    await test.step("Changing the host password on a phone, cut off mid-save", async () => {
      await setHostPasswordFromAnotherDevice(daemon, "initial-secret-1");
      await expectHostPassword(page, "On");
      await page.setViewportSize({ width: 390, height: 844 });
      await openHostPasswordSheet(page);
      await changeHostPasswordAcrossDisconnect(page, gate, {
        current: "initial-secret-1",
        next: "rotated-secret-2",
      });

      // Remove password waits for the reconnected host to confirm the current access policy before
      // allowing confirmation, so an offline access-control change updates the warning first.
      await page.setViewportSize({ width: 1280, height: 720 });
      await openHostPasswordSheet(page);
      await startRemovingHostPassword(page);
      await expectSignInAfterRemoval(page, "Invite required");
      await expect(page.getByTestId("daemon-password-submit-button")).toBeEnabled();
      await gate.drop();
      await gate.waitForBlockedConnection();
      await expect(page.getByTestId("daemon-password-submit-button")).toBeDisabled();
      await changeAccessFromHostCli(daemon, "disable");
      const heldRemovalPolicy = holdAccessStatusRefresh(gate);
      try {
        gate.restore();
        await heldRemovalPolicy.waitForHeldRequest();
        await expectSignInAfterRemoval(page, "Invite required");
        await expect(page.getByTestId("daemon-password-submit-button")).toBeDisabled();
        heldRemovalPolicy.release();
      } finally {
        heldRemovalPolicy.remove();
      }
      await expectDevicesPageOnline(page);
      await expectSignInAfterRemoval(page, "No sign-in required on direct connections");
      await expect(page.getByTestId("daemon-password-submit-button")).toBeEnabled();
      await cancelHostPasswordSheet(page);
      await changeAccessFromHostCli(daemon, "enable");
      await expectAccessControl(page, "on");

      await setHostPasswordFromAnotherDevice(daemon, null);
      await expectHostPassword(page, "Off");

      // A Set password sheet auto-closes on reconnect if the password was already set while away.
      await openHostPasswordSheet(page);
      await gate.drop();
      await gate.waitForBlockedConnection();
      await setHostPasswordFromAnotherDevice(daemon, "applied-before-drop");
      gate.restore();
      await expectDevicesPageOnline(page);
      await expectHostPasswordSheetClosed(page);
      await expectHostPassword(page, "On");
      await setHostPasswordFromAnotherDevice(daemon, null);
      await expectHostPassword(page, "Off");
    });

    await test.step("Connect a device for Alex and Edit profile survive a connection drop on a phone", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      const heldCreate = holdInviteCreate(gate);
      try {
        await openAddDeviceForPerson(page, "Alex");
        await heldCreate.waitForHeldRequest();
        await gate.drop();
        await expectSheetLostConnection(page, "pair-or-invite");
      } finally {
        heldCreate.remove();
      }
      // Hold the reconnect status refresh: the open sheet keeps its error visible,
      // and blocks issuing a fresh invite until the new connection answers.
      const heldRefresh = holdInviteRefresh(gate);
      try {
        gate.restore();
        await expectDevicesPageOnline(page);
        await heldRefresh.waitForHeldRequest();
        await expect(page.getByTestId("pair-or-invite-sheet")).toContainText(
          "Connect a device for Alex",
        );
        await expect(page.getByTestId("pair-or-invite-create-new")).toBeDisabled();
        heldRefresh.release();
      } finally {
        heldRefresh.remove();
      }
      await expect(page.getByTestId("pair-or-invite-create-new")).toBeEnabled();
      await page.getByTestId("pair-or-invite-create-new").click();
      await expectPairingOffer(page, daemon);
      await closePairOrInviteSheet(page);

      await openEditProfile(page);
      const heldProfileSave = holdProfileUpdate(gate);
      try {
        await submitProfileNameChange(page, "Mo Offline");
        await heldProfileSave.waitForHeldRequest();
        await gate.drop();
        await expectSheetLostConnection(page, "edit-profile");
        await expect(page.getByTestId("edit-profile-save")).toBeDisabled();
      } finally {
        heldProfileSave.remove();
      }
      // Hold the reconnect access refresh: Save stays disabled until the current connection
      // confirms the signed-in account, preventing a previous account's draft from saving onto
      // another account.
      const heldAccess = holdAccessStatusRefresh(gate);
      try {
        gate.restore();
        await heldAccess.waitForHeldRequest();
        await expect(page.getByTestId("edit-profile-name")).toHaveValue("Mo Offline");
        await expect(page.getByTestId("edit-profile-save")).toBeDisabled();
        heldAccess.release();
      } finally {
        heldAccess.remove();
      }
      await expectDevicesPageOnline(page);
      await page.getByTestId("edit-profile-save").click();
      await expectEditProfileClosed(page);
      await expectToast(page, "Account updated");
    });

    await test.step("A Devices page stays mounted while the host is away, and never leaks onto an offline host", async () => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await gate.drop();
      await gate.waitForBlockedConnection();
      await expectDevicesPageStayedMountedOffline(page);
      gate.restore();
      await expectDevicesPageOnline(page);

      // Add a second host and stop it. Switching to it from the loaded host's Devices page opens
      // its Connection page, with its own Devices page out of reach until it answers again.
      const offlineDaemon = await startIsolatedHostDaemon("pair-device-browser-offline-host", {
        mutableRelay: { enabled: true },
      });
      try {
        const offlinePort = offlineDaemon.port;
        const offlineServerId = offlineDaemon.serverId;
        await addDirectHostFromSettings(page, { host: "127.0.0.1", port: offlinePort });
        await offlineDaemon.close();
        await selectSettingsHost(page, daemon.serverId);
        await openSettingsHostSection(page, daemon.serverId, "devices");
        await expectPersonListed(page, "Alex");
        await pressSettingsHost(page, offlineServerId);
        await expectHostConnectionPage(page, offlineServerId);
        await expectDaemonPagesUnavailable(page);
      } finally {
        await offlineDaemon.close();
      }
      await selectSettingsHost(page, daemon.serverId);
      await openSettingsHostSection(page, daemon.serverId, "devices");
      await expectPersonListed(page, "Alex");
    });

    await test.step("Removing a person in a wide window while the host is away", async () => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await expandPerson(page, "Alex");
      await openRemovePerson(page, "Alex");
      await gate.drop();
      await gate.waitForBlockedConnection();
      await confirmSignOut(page, "remove-person");
      await expectSheetLostConnection(page, "remove-person");
      gate.restore();
      await expectDevicesPageOnline(page);
      await pressAgainInPlace(page);
      await expectSignOutSheetClosed(page, "remove-person");
      await expectNoSharedAccessPeople(page);
    });
  } finally {
    await phone?.close();
    await daemon.close();
  }
});

test("signing out does not offer a way back on a host that refuses the device for good", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-sign-out-older-host", {
    mutableRelay: { enabled: true },
  });
  let phone: Awaited<ReturnType<typeof connectInvitedDevice>> | null = null;
  try {
    phone = await connectInvitedDevice(daemon, { account: "Alex", device: "Alex's phone" });
    await stripServerFeature(page, {
      port: String(daemon.port),
      feature: "independentHostPassword",
    });
    await preparePairingHost(page, daemon);
    await expandPerson(page, "Alex");
    await openSignOutDevice(page, "Alex's phone");
    await expectSignOutSaysOnly(
      page,
      "sign-out-device",
      "This device will be signed out and disconnected.",
    );
    await cancelSignOut(page, "sign-out-device");
    await openRemovePerson(page, "Alex");
    await expectSignOutSaysOnly(
      page,
      "remove-person",
      "All of this account's devices will be signed out and disconnected.",
    );
  } finally {
    await phone?.close();
    await daemon.close();
  }
});

test("setting a password opens on what it does, above a list of devices taller than a phone", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-password-phone", {
    mutableRelay: { enabled: true },
  });
  const others = ["Ana", "Ben", "Cleo", "Dev"].map((name) =>
    createHostClient(`127.0.0.1:${daemon.port}`, {
      clientId: `cid_e2e_password_${name}`,
      clientType: "mobile",
      clientInfo: { name, platform: "ios" },
      reconnect: { enabled: false },
    }),
  );
  try {
    await Promise.all(others.map((other) => other.connect()));
    await preparePairingHost(page, daemon);
    await page.setViewportSize({ width: 390, height: 844 });
    await openHostPasswordSheet(page);
    await expectDisconnectedByPassword(page, ["Ana", "Ben", "Cleo", "Dev"]);
    await expectPasswordSheetOpensOnWhatItDoes(page);
  } finally {
    await Promise.all(others.map((other) => other.close()));
    await daemon.close();
  }
});

test("sets, changes and removes the password of a host without accounts", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-password-legacy", {
    mutableRelay: { enabled: true },
  });
  try {
    const gate = await installDaemonWebSocketGate(page, {
      port: daemon.port,
      stripServerFeatures: ["daemonAccounts"],
    });
    await openDevicesPage(page, daemon);
    await test.step("Setting it from the sheet that pairs a device", async () => {
      await openRelayPairing(page);
      await openPasswordStepOfPairing(page);
      await expectPasswordSheetSays(page, "Anyone with this password gets full control.");
      await submitNewHostPassword(page, "correct-horse-battery");
      await expectPairingSaysPasswordProtected(page);
      await closeRelayPairing(page.getByTestId("devices-relay-pairing"));
    });
    await expectHostPassword(page, "On");

    await openHostPasswordSheet(page);
    await expectPasswordSheetSays(page, "Everyone using the current password is signed out.");
    await test.step("Dropping the connection mid-change keeps the sheet open with an error", async () => {
      await changeHostPasswordAcrossDisconnect(page, gate, {
        current: "correct-horse-battery",
        next: "battery-staple",
      });
    });

    await openHostPasswordSheet(page);
    await startRemovingHostPassword(page);
    await expectRemovalOpensHost(page);
    await expectNoSignInAfterRemoval(page);
    await confirmHostPasswordRemoval(page, "battery-staple");
    await expectHostPasswordSheetClosed(page);
    await expectHostPassword(page, "Off");
  } finally {
    await daemon.close();
  }
});

test("an open Devices page follows access changes made on the host and from another device", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-access-elsewhere", {
    mutableRelay: { enabled: true },
  });
  try {
    const gate = await installDaemonWebSocketGate(page, { port: daemon.port });
    await preparePairingHost(page, daemon);
    await expectSignInStatus(page, "No sign-in required");
    const connections = gate.getClientRequestCount("hello");
    expect(connections).toBeGreaterThan(0);

    await test.step("Requiring relay invites on the host, under an open confirmation", async () => {
      await openEnableAccessControl(page);
      await expectAccessControlSheetSays(
        page,
        "This device signs in as Owner. Relay connections will permanently require an invite.",
      );
      await changeAccessFromHostCli(daemon, "require-relay-invites");
      await expectAccessControlSheetSays(page, "This device signs in as Owner.");
      await cancelAccessControlSheet(page);
      await expectSignInStatus(page, "No sign-in required on direct connections");
      await expectNoRelayInvitesOffer(page);
    });

    // Turned on from this browser, which saves its sign-in and keeps it connected from here on.
    await enableAccessControl(page);
    await expectSignInStatus(page, "Invite required");

    await test.step("Turning access control off on the host, under an open confirmation", async () => {
      await openTurnOffAccessControl(page);
      await changeAccessFromHostCli(daemon, "disable");
      await expectNoAccessControlSheet(page);
      await expectAccessControl(page, "off");
      await expectSignInStatus(page, "No sign-in required on direct connections");
    });

    await test.step("Turning access control on on the host, under an open confirmation", async () => {
      await openEnableAccessControl(page);
      await changeAccessFromHostCli(daemon, "enable");
      await expectNoAccessControlSheet(page);
      await expectAccessControl(page, "on");
      await expectSignInStatus(page, "Invite required");
    });

    await test.step("Turning it off again does not bring the confirmation back", async () => {
      await changeAccessFromHostCli(daemon, "disable");
      await expectAccessControl(page, "off");
      await expectNoAccessControlSheet(page);
      await changeAccessFromHostCli(daemon, "enable");
      await expectAccessControl(page, "on");
    });

    await test.step("Setting and removing the host password from another device", async () => {
      await setHostPasswordFromAnotherDevice(daemon, "correct-horse-battery");
      await expectHostPassword(page, "On");
      await expectAccessControl(page, "on");
      await expectSignInStatus(page, "Host password or invite required");

      await setHostPasswordFromAnotherDevice(daemon, null);
      await expectHostPassword(page, "Off");
      await expectSignInStatus(page, "Invite required");
    });

    expect(gate.getClientRequestCount("hello")).toBe(connections);
  } finally {
    await daemon.close();
  }
});

test("the host password sheet keeps saying what was submitted until the host answers", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-password-held", {
    mutableRelay: { enabled: true },
  });
  const already = connectionWithoutSignIn(daemon.port, "mobile", "Ana");
  const later = connectionWithoutSignIn(daemon.port, "mobile", "Ben");
  try {
    await already.connect();
    const gate = await installDaemonWebSocketGate(page, { port: daemon.port });
    await preparePairingHost(page, daemon);
    const passwordChange = holdPasswordChange(gate);
    await openHostPasswordSheet(page);
    await expectDisconnectedByPassword(page, ["Ana"]);
    await submitNewHostPassword(page, "correct-horse-battery");
    await passwordChange.waitForHeldRequest();

    await later.connect();
    await expectConnection(page, "Ben");
    await expectDisconnectedByPassword(page, ["Ana"]);

    passwordChange.release();
    await expectHostPasswordSheetClosed(page);
    await expectHostPassword(page, "On");
  } finally {
    await Promise.all([already.close(), later.close()]);
    await daemon.close();
  }
});

test("a pairing sheet stays on its password step until the host answers", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-password-step", {
    mutableRelay: { enabled: true },
  });
  try {
    const gate = await installDaemonWebSocketGate(page, { port: daemon.port });
    await openSetupMobileStep(page, daemon);
    const passwordChange = holdPasswordChange(gate);
    const pairing = await openRelayPairingFromSetup(page);
    await openPasswordStepOfPairing(pairing);
    await submitNewHostPassword(page, "correct-horse-battery");
    await passwordChange.waitForHeldRequest();

    await goBackInSheet(pairing);
    await page.keyboard.press("Escape");
    await expectSettingHostPassword(page);

    passwordChange.release();
    await expectPairingSaysPasswordProtected(pairing);
    await expectToast(page, "Host password set");
    await closeRelayPairing(pairing);
  } finally {
    await daemon.close();
  }
});

test("an open invite form follows an access change without going back to loading", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-invite-elsewhere", {
    mutableRelay: { enabled: true },
  });
  try {
    const gate = await installDaemonWebSocketGate(page, { port: daemon.port });
    await preparePairingHost(page, daemon);
    await enableAccessControl(page);
    await openInviteSomeone(page);
    await fillInviteSomeone(page, "Alex", "collaborator");

    const accessRead = gate.routeClientRequests(
      (request) => (request.type === "access.status.get.request" ? "hold" : null),
      "The access status read is held",
    );
    await changeAccessFromHostCli(daemon, "disable");
    await accessRead.waitForHeldRequest();
    await expectInviteFormReady(page, "Alex");

    accessRead.release();
    await expectInviteFormReady(page, "Alex");
  } finally {
    await daemon.close();
  }
});

test("leaves access control to the owner on a host with a password", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-independent-password", {
    mutableRelay: { enabled: true },
  });
  try {
    await preparePairingHost(page, daemon);
    await openHostPasswordSheet(page);
    await submitNewHostPassword(page, "correct-horse-battery");
    await expectHostPasswordSheetClosed(page);
    await expectSignInStatus(page, "Host password or invite required");
    await expectNoRelayInvitesOffer(page);
    await expectAccessControl(page, "off");
    await test.step("Without access control, removing the password opens the host", async () => {
      await openHostPasswordSheet(page);
      await expectPasswordSheetSays(page, "Everyone using the current password is signed out.");
      await startRemovingHostPassword(page);
      await expectSignInAfterRemoval(page, "No sign-in required");
      await cancelHostPasswordSheet(page);
    });

    await test.step("Turning it on says the relay stays invite-only", async () => {
      await openEnableAccessControl(page);
      await expectAccessControlSheetSays(
        page,
        "This device signs in as Owner. Relay connections will permanently require a password or invite.",
      );
      await expectSignInAfterChange(page, "Host password or invite required");
      await confirmEnableAccessControl(page);
    });
    await expectSignInStatus(page, "Host password or invite required");
    await test.step("With it, removing the password signs out everyone who uses it", async () => {
      await openHostPasswordSheet(page);
      await startRemovingHostPassword(page);
      await expectPasswordSheetSays(page, "Everyone using the password is signed out.");
      await expectSignInAfterRemoval(page, "Invite required");
      await cancelHostPasswordSheet(page);
    });
    await test.step("Turning it off does not open a host that has a password", async () => {
      await openTurnOffAccessControl(page);
      await expectSignInAfterChange(page, "Host password or invite required");
      await cancelAccessControlSheet(page);
    });
    await disableAccessControl(page);
  } finally {
    await daemon.close();
  }
});

test("turns relay on from Connect another device and creates an invite", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-relay-off", {
    mutableRelay: { enabled: false },
  });
  try {
    await preparePairingHost(page, daemon);
    await openConnectAnotherDevice(page);
    await expectRelayOffInPairOrInvite(page);
    await closePairOrInviteSheet(page);

    await openConnectAnotherDevice(page);
    await enableRelayInPairOrInvite(page);
    await expectPairingOffer(page, daemon);
    await closePairOrInviteSheet(page);
  } finally {
    await daemon.close();
  }
});

test("turns Relay off and on from Devices, asking first when a device is connected through it", async ({
  page,
}) => {
  // The journey restarts the host once and waits for its relay connection four times.
  test.setTimeout(180_000);
  const host = await startRelayHost("devices-relay-toggle");
  const { daemon, relayEndpoint } = host;
  const connected = `Connected · ${relayEndpoint}`;
  const off = `Off · ${relayEndpoint}`;
  const phones: RelayPhone[] = [];
  try {
    await preparePairingHost(page, daemon);
    await expectRelay(page, "on", connected);
    await expectRelayInvitesOffer(page);

    await test.step("With nobody connected through it, Relay turns off at once and stays off", async () => {
      await turnRelayOffAtOnce(page);
      await expectRelay(page, "off", off);
      await expectNoRelayInvitesOffer(page);
      await daemon.restart();
      await preparePairingHost(page, daemon);
      await expectRelay(page, "off", off);
    });

    await test.step("Turning it back on reconnects, and a phone gets in", async () => {
      await turnRelayOn(page);
      await expectRelay(page, "on", connected);
      await expectRelayInvitesOffer(page);
      phones.push(await connectPhoneOverRelay(daemon, "Pixel 10"));
      await expectConnection(page, "Pixel 10");
    });

    await test.step("Turning it off names the phone, and Cancel keeps it connected", async () => {
      await openTurnOffRelay(page);
      await expectTurnOffRelayLists(page, ["Pixel 10"]);
      await cancelTurnOffRelay(page);
      await expectPhoneConnected(phones[0], true);
    });

    await test.step("Confirming disconnects the phone right away", async () => {
      await openTurnOffRelay(page);
      await confirmTurnOffRelay(page);
      await expectNoConnection(page, "Pixel 10");
      await expectPhoneConnected(phones[0], false);
      await expectRelay(page, "off", off);
    });

    await test.step("Turned on again, the phone can come back", async () => {
      await turnRelayOn(page);
      await expectRelay(page, "on", connected);
      phones.push(await connectPhoneOverRelay(daemon, "Pixel 10"));
      await expectConnection(page, "Pixel 10");
    });
  } finally {
    try {
      await Promise.all(phones.map((phone) => phone.close()));
    } finally {
      await host.close();
    }
  }
});

test("moves a host between relays from Devices, warning before it cuts a phone off", async ({
  page,
}) => {
  // The journey waits for the host's relay connection twice and for two phones.
  test.setTimeout(180_000);
  const host = await startHostWithSpareRelays("devices-relay-server");
  const { daemon, relayA, relayB } = host;
  const phones: RelayPhone[] = [];
  try {
    await preparePairingHost(page, daemon);
    await expectRelay(page, "off", "Off");

    await test.step("Its own relay is picked while Relay is off, then connects", async () => {
      await openRelayServer(page);
      await expectDefaultRelayPicked(page);
      await enterCustomRelay(page, relayA);
      await expectRelayServerDisconnectsNobody(page);
      await saveRelayServer(page);
      await expectRelay(page, "off", `Off · ${relayA}`);
      await turnRelayOn(page);
      await expectRelay(page, "on", `Connected · ${relayA}`);
      phones.push(await connectPhoneOverRelay(daemon, "Pixel 10"));
      await expectConnection(page, "Pixel 10");
    });

    await test.step("Another relay names the phone, and Cancel keeps it connected", async () => {
      await openRelayServer(page);
      await enterCustomRelay(page, relayB);
      await expectRelayServerDisconnects(page, ["Pixel 10"]);
      await cancelRelayServer(page);
      await expectPhoneConnected(phones[0], true);
      await expectRelay(page, "on", `Connected · ${relayA}`);
    });

    await test.step("Saving it cuts the phone off, and a new link gets a phone in", async () => {
      await openRelayServer(page);
      await enterCustomRelay(page, relayB);
      await saveRelayServer(page);
      await expectPhoneConnected(phones[0], false);
      await expectNoConnection(page, "Pixel 10");
      await expectRelay(page, "on", `Connected · ${relayB}`);
      await expectPairingLinkUses(daemon, relayB);
      phones.push(await connectPhoneOverRelay(daemon, "iPhone 18"));
      await expectConnection(page, "iPhone 18");
    });

    await test.step("Default goes back to the relay Paseo hosts", async () => {
      // Off, so the test never dials the hosted relay.
      await openTurnOffRelay(page);
      await confirmTurnOffRelay(page);
      await openRelayServer(page);
      await pickDefaultRelay(page);
      await saveRelayServer(page);
      await expectRelay(page, "off", "Off");
      await openRelayServer(page);
      await expectDefaultRelayPicked(page);
    });
  } finally {
    try {
      await Promise.all(phones.map((phone) => phone.close()));
    } finally {
      await host.close();
    }
  }
});

test("warns a device connected through Relay before it disconnects itself", async ({ page }) => {
  const host = await startRelayHost("devices-relay-this-device");
  try {
    await openDevicesPageOverRelay(page, host.daemon);
    await expectRelay(page, "on", `Connected · ${host.relayEndpoint}`);
    await openTurnOffRelay(page);
    await expectTurnOffRelayWarnsThisDevice(page);
    await expectTurnOffRelayLists(page, ["This device · Relay"]);
    await confirmTurnOffRelay(page);
    await expectDisconnectedByRelayTurnOff(page);
  } finally {
    await host.close();
  }
});

test("offers no way to turn Relay on when the host was started with it off", async ({ page }) => {
  // Without `mutableRelay`, the test daemon starts with PASEO_RELAY_ENABLED=0.
  const daemon = await startIsolatedHostDaemon("devices-relay-locked");
  try {
    await preparePairingHost(page, daemon);
    await expectRelayLockedOff(page, "PASEO_RELAY_ENABLED");
    await openConnectAnotherDevice(page);
    await expectRelayLockedOffInPairOrInvite(page, "PASEO_RELAY_ENABLED");
  } finally {
    await daemon.close();
  }
});

test("asks for a host update when Tailscale controls are unavailable", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon("pair-device-browser-old-host", {
    publishedVersion: "0.13.0-beta.2",
  });
  try {
    await gotoAppShell(page);
    await openSettings(page);
    await addDirectHostFromSettings(page, { host: "127.0.0.1", port: daemon.port });
    await selectSettingsHost(page, daemon.serverId);
    await openSettingsHostSection(page, daemon.serverId, "devices");
    await expectTailscaleUpdateRequired(page);
  } finally {
    await daemon.close();
  }
});

test("turns Tailscale on and off from Devices, asking first over Tailscale", async ({
  page,
  baseURL,
}, testInfo) => {
  test.skip(process.platform !== "linux", "Uses a second IPv4 loopback address");
  // The journey opens Devices or the setup six times, two of them over a slowed connection.
  test.setTimeout(180_000);
  if (!baseURL) throw new Error("Expected the app base URL");
  const daemon = await startTailscaleTestDaemon(baseURL);
  try {
    await preparePairingHost(page, daemon);
    await enableTailscale(page);
    await expectTailscaleAddress(page, daemon.tailscaleAddress);
    await page.screenshot({ path: testInfo.outputPath("devices.png") });

    await test.step("Folded, Ways to connect names the ways that are on", async () => {
      await foldWaysToConnect(page);
      await expectWaysToConnectFolded(page, "Tailscale");
      await expandWaysToConnect(page);
      await disableTailscale(page, daemon.tailscaleAddress);
      await foldWaysToConnect(page);
      await expectWaysToConnectFolded(page, "Off");
      await expandWaysToConnect(page);
      await enableTailscale(page);
    });

    await test.step("While its status loads, the row never shows Tailscale off", async () => {
      const address = daemon.tailscaleAddress;
      await expectTailscaleRowLoadsOn(page, address, () => openSetupMobileStep(page, daemon));
      const restoreSpeed = await slowConnectionToHost(page, daemon.port, 150);
      await expectTailscaleRowLoadsOn(page, address, () => preparePairingHost(page, daemon));
      await test.step("Turning Tailscale off and back on settles over a slow connection", async () => {
        await disableTailscale(page, address);
        await enableTailscale(page);
        await expectTailscaleAddress(page, address);
      });
      restoreSpeed();
    });

    await disableTailscale(page, daemon.tailscaleAddress);

    await test.step("Over Tailscale, turning it off asks first and Cancel changes nothing", async () => {
      await enableTailscale(page);
      await connectThroughTailscale(page, daemon);
      await cancelTailscaleTurnOff(page, daemon.tailscaleAddress);
    });
    await test.step("Confirming turns it off and cuts this connection", async () => {
      await confirmTailscaleTurnOff(page, daemon.tailscaleAddress);
    });
  } finally {
    await daemon.close();
  }
});

test("refreshes Tailscale availability in place after Tailscale starts", async ({
  page,
  baseURL,
}) => {
  test.skip(process.platform !== "linux", "Uses a second IPv4 loopback address");
  test.setTimeout(120_000);
  if (!baseURL) throw new Error("Expected the app base URL");
  const daemon = await startTailscaleTestDaemon(baseURL, { initialAvailable: false });
  const statusPolling = observeDaemonStatusPolling(page, daemon.port);
  try {
    await preparePairingHost(page, daemon);
    await expectTailscaleUnavailable(page);

    await test.step("Refreshing while still unavailable shows progress and stays unavailable", async () => {
      const restoreSpeed = await slowConnectionToHost(page, daemon.port, 250);
      await preparePairingHost(page, daemon);
      await expectTailscaleUnavailable(page);
      await refreshTailscaleAvailability(page);
      await page.getByRole("button", { name: "Refreshing...", exact: true }).waitFor();
      await expectTailscaleUnavailable(page);
      restoreSpeed();
    });

    await test.step("Refreshing after Tailscale starts enables the switch in place", async () => {
      await statusPolling.waitForFreshPollWindow();
      await daemon.setTailscaleAvailable(true);
      const refreshRequest = statusPolling.waitForStatusRequest(1_000);
      await refreshTailscaleAvailability(page);
      await refreshRequest;
      await expectTailscaleAvailable(page, { timeout: 1_000 });
      await enableTailscale(page);
      await expectTailscaleAddress(page, daemon.tailscaleAddress);
      await disableTailscale(page, daemon.tailscaleAddress);
    });

    await test.step("Setup mobile step also refreshes Tailscale availability in place", async () => {
      await daemon.setTailscaleAvailable(false);
      await openSetupMobileStep(page, daemon);
      await expectTailscaleUnavailable(page);
      await statusPolling.waitForFreshPollWindow();
      await daemon.setTailscaleAvailable(true);
      const refreshRequest = statusPolling.waitForStatusRequest(1_000);
      await refreshTailscaleAvailability(page);
      await refreshRequest;
      await expectTailscaleAvailable(page, { timeout: 1_000 });
    });
  } finally {
    await daemon.close();
  }
});
