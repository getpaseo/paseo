import { expect } from "@playwright/test";
import { buildSettingsSectionRoute } from "../../src/utils/host-routes";
import { test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  askToLeaveHost,
  cancelHostRemoval,
  confirmHostRemoval,
  expectHostConnectionLost,
  expectLeaveHostOffered,
  expectRemoveConfirmation,
  expectRemoveHostNeverShown,
  expectRemoveHostOffered,
  listAccountDevices,
  recordRemoveHostWording,
} from "../support/helpers/host-leave";
import { connectHostOwner } from "../support/helpers/host-owner";
import { joinHostWithInviteLink } from "../support/helpers/host-refusal";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { expectNoHostRefusalSheet, openClientHostSettings } from "../support/helpers/settings";

test("a signed-in device leaves a shared host and gives up its access", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon("leave-host");
  try {
    const owner = await connectHostOwner(daemon);
    try {
      const network = await installDaemonWebSocketGate(page, { port: daemon.port });

      await test.step("is offered Leave host once signed in", async () => {
        await gotoAppShell(page);
        await openSettings(page);
        await joinHostWithInviteLink(page, await owner.inviteMember("Teammate"));
        await openClientHostSettings(page, daemon.serverId);
        await expectLeaveHostOffered(page);
        expect(await listAccountDevices(daemon, "Teammate")).toHaveLength(1);
      });

      await test.step("is offered Remove host while the host is offline", async () => {
        await network.drop();
        await expectRemoveHostOffered(page);
        network.restore();
        await expectLeaveHostOffered(page);
      });

      await test.step("asks again when the host drops before confirming", async () => {
        await askToLeaveHost(page);
        await network.drop();
        await expectHostConnectionLost(page);
        await confirmHostRemoval(page, "Leave host");
        await expectRemoveConfirmation(page);
        await cancelHostRemoval(page);
        network.restore();
        await expectLeaveHostOffered(page);
      });

      await test.step("never says Remove host while leaving drops the connection", async () => {
        await askToLeaveHost(page);
        await recordRemoveHostWording(page);
        await confirmHostRemoval(page, "Leave host");
      });

      await test.step("lands on the hosts list with its access revoked", async () => {
        await expectAppRoute(page, buildSettingsSectionRoute("hosts"));
        await expect(page.getByTestId(`client-host-row-${daemon.serverId}`)).toHaveCount(0);
        await expectNoHostRefusalSheet(page);
        await expect(page.getByText("Host not found", { exact: true })).toHaveCount(0);
        await expectRemoveHostNeverShown(page);
        await expect.poll(() => listAccountDevices(daemon, "Teammate")).toEqual([]);
      });
    } finally {
      await owner.close();
    }
  } finally {
    await daemon.close();
  }
});
