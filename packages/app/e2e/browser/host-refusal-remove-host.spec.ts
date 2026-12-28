import { expect } from "@playwright/test";
import { buildSettingsSectionRoute } from "../../src/utils/host-routes";
import { test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { TEST_HOST_LABEL } from "../support/helpers/daemon-registry";
import { connectHostOwner } from "../support/helpers/host-owner";
import {
  cancelRemovingRefusedHost,
  expectNoRetryOffered,
  expectRefusedAs,
  joinHostWithInviteLink,
  removeRefusedHost,
} from "../support/helpers/host-refusal";
import { reloadPreservingHostRegistry } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { expectSignedInAs, openHostDevices } from "../support/helpers/paste-invite";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { getServerId } from "../support/helpers/server-id";
import {
  expectNoHostRefusalSheet,
  openClientHostSettings,
  seedSavedSettingsHosts,
  submitHostRefusalPassword,
} from "../support/helpers/settings";

test("a device that lost its access removes the host from the refusal sheet and can join it again", async ({
  page,
}) => {
  const daemon = await startIsolatedHostDaemon("refusal-remove-host");
  try {
    const owner = await connectHostOwner(daemon);
    try {
      const savedHost = page.getByTestId(`client-host-row-${daemon.serverId}`);

      await test.step("joins the host by invite, then has its access revoked", async () => {
        await gotoAppShell(page);
        await openSettings(page);
        await joinHostWithInviteLink(page, await owner.inviteMember("Teammate"));
        await openClientHostSettings(page, daemon.serverId);
        await owner.revokeMember("Teammate");
        await expectRefusedAs(page, "Invite required");
        await expectNoRetryOffered(page);
      });

      await test.step("keeps the host when the removal is cancelled", async () => {
        await cancelRemovingRefusedHost(page);
        await expectRefusedAs(page, "Invite required");
      });

      // A fresh load is refused before this run ever connected to the host.
      await test.step("removes a host that refused it at startup", async () => {
        await reloadPreservingHostRegistry(page);
        await expectRefusedAs(page, "Invite required");
        await removeRefusedHost(page);

        await expectAppRoute(page, buildSettingsSectionRoute("hosts"));
        await expectNoHostRefusalSheet(page);
        await expect(savedHost).toHaveCount(0);
        await expect(page.getByText("Host not found", { exact: true })).toHaveCount(0);
      });

      await test.step("stays removed after a reload", async () => {
        await reloadPreservingHostRegistry(page);
        await expect(page.getByTestId("page-title")).toBeVisible();
        await expect(savedHost).toHaveCount(0);
        await expectNoHostRefusalSheet(page);
      });

      await test.step("joins the same host again with a new invite", async () => {
        await joinHostWithInviteLink(page, await owner.inviteMember("Returning teammate"));
        await openHostDevices(page, daemon);
        await expectSignedInAs(page, "Returning teammate");
        await expectNoHostRefusalSheet(page);
      });

      await test.step("is offered no retry once only this device is signed out", async () => {
        await openClientHostSettings(page, daemon.serverId);
        await owner.revokeMemberDevice("Returning teammate");
        await expectRefusedAs(page, "Invite required");
        await expectNoRetryOffered(page);
      });
    } finally {
      await owner.close();
    }
  } finally {
    await daemon.close();
  }
});

// A failed sign-in keeps the sheet open by itself, so removing the host has to close it.
test("removes a host that never connected and became unreachable during sign-in", async ({
  page,
}) => {
  const password = "refusal remove password";
  const daemon = await startIsolatedHostDaemon("refusal-remove-unreachable", {
    environment: { PASEO_PASSWORD: password },
  });
  try {
    const network = await installDaemonWebSocketGate(page, { port: daemon.port });
    await seedSavedSettingsHosts(page, [
      {
        serverId: getServerId(),
        label: TEST_HOST_LABEL,
        endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
      },
      { serverId: daemon.serverId, label: "Password host", endpoint: `127.0.0.1:${daemon.port}` },
    ]);
    await page.reload();
    await openSettings(page);
    await openClientHostSettings(page, daemon.serverId);
    await expectRefusedAs(page, "Password required");

    await network.drop();
    await submitHostRefusalPassword(page, password);
    await expect(page.getByTestId("host-password-field-error")).toBeVisible({ timeout: 30_000 });
    await removeRefusedHost(page);

    await expectAppRoute(page, buildSettingsSectionRoute("hosts"));
    await expect(page.getByTestId(`client-host-row-${daemon.serverId}`)).toHaveCount(0);
    await expectNoHostRefusalSheet(page);
  } finally {
    await daemon.close();
  }
});

test("a removed person on a password host redeems a fresh invite right from the password prompt", async ({
  page,
}) => {
  const password = "host-secret-password";
  const daemon = await startIsolatedHostDaemon("refusal-password-paste-invite", {
    environment: { PASEO_PASSWORD: password },
  });
  try {
    const owner = await connectHostOwner(daemon);
    try {
      await gotoAppShell(page);
      await openSettings(page);
      await joinHostWithInviteLink(page, await owner.inviteMember("Teammate"));
      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "Teammate");

      await owner.revokeMember("Teammate");
      await expectRefusedAs(page, "Password required");

      const freshInvite = await owner.inviteMember("Returning teammate");
      const pasteButton = page.getByTestId("host-refusal-sheet-secondary-pair_link");
      await expect(pasteButton).toBeVisible();
      await expect(pasteButton).toHaveText("Paste invite link");
      await pasteButton.click();

      await expect(page.getByTestId("pair-link-modal")).toBeVisible();
      await page.getByTestId("pair-link-input").fill(freshInvite);
      await page.getByTestId("pair-link-submit").click();
      await expect(page.getByTestId("pair-link-modal")).toHaveCount(0, { timeout: 30_000 });

      await openHostDevices(page, daemon);
      await expectSignedInAs(page, "Returning teammate");
      await expectNoHostRefusalSheet(page);
    } finally {
      await owner.close();
    }
  } finally {
    await daemon.close();
  }
});
