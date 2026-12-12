import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { addConnectedHostAndReload, waitForConnectedHost } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  addDirectHostFromSettings,
  clickSettingsBackToWorkspace,
} from "../support/helpers/settings";

test("a routed host reconnects when its gateway changes connections", async ({ page }) => {
  test.setTimeout(120_000);
  const gateway = await startIsolatedHostDaemon("route-reconnect-gateway");
  try {
    const child = await startIsolatedHostDaemon("route-reconnect-child");
    try {
      const gatewayClient = await connectDaemonClient<DaemonClient>({
        port: gateway.port,
        clientIdPrefix: "route-reconnect-setup",
      });
      try {
        await gatewayClient.addHost({
          connection: `127.0.0.1:${child.port}`,
          label: "Routed child",
        });
        await expect
          .poll(async () => (await gatewayClient.listHosts()).hosts[0]?.status)
          .toBe("online");

        await test.step("Connect to the gateway and discover its routed child", async () => {
          await gotoAppShell(page);
          await addConnectedHostAndReload(page, {
            serverId: gateway.serverId,
            label: "Route gateway",
            port: gateway.port,
          });
          await waitForConnectedHost(page, { serverId: child.serverId, endpoint: "Via" });
        });

        await test.step("Switch the gateway address and reconnect the child in the same window", async () => {
          await openSettings(page);
          await addDirectHostFromSettings(page, { host: "localhost", port: gateway.port });
          await clickSettingsBackToWorkspace(page);
          await waitForConnectedHost(page, {
            serverId: gateway.serverId,
            endpoint: `localhost:${gateway.port}`,
          });
          await waitForConnectedHost(page, { serverId: child.serverId, endpoint: "Via" });
        });
      } finally {
        await gatewayClient.close();
      }
    } finally {
      await child.close();
    }
  } finally {
    await gateway.close();
  }
});
