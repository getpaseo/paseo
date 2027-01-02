import type { Page } from "@playwright/test";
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

function savedConnectionTypes(page: Page, serverId: string): Promise<string[] | undefined> {
  return page.evaluate((id) => {
    const hosts: { serverId: string; connections: { type: string }[] }[] = JSON.parse(
      localStorage.getItem("@paseo:daemon-registry") ?? "[]",
    );
    return hosts.find((host) => host.serverId === id)?.connections.map(({ type }) => type);
  }, serverId);
}

test("a host its gateway unlists keeps the connection added in another tab", async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const gateway = await startIsolatedHostDaemon("unlisted-tabs-gateway");
  try {
    const child = await startIsolatedHostDaemon("unlisted-tabs-child");
    try {
      const gatewayClient = await connectDaemonClient<DaemonClient>({
        port: gateway.port,
        clientIdPrefix: "unlisted-tabs-setup",
      });
      try {
        const { registrationId } = await gatewayClient.addHost({
          connection: `127.0.0.1:${child.port}`,
          label: "Routed child",
        });
        const otherTab = await context.newPage();

        await test.step("Both tabs reach the child through the gateway", async () => {
          await gotoAppShell(page);
          await addConnectedHostAndReload(page, {
            serverId: gateway.serverId,
            label: "Gateway",
            port: gateway.port,
          });
          await waitForConnectedHost(page, { serverId: child.serverId, endpoint: "Via" });
          await otherTab.goto("/");
          await waitForConnectedHost(otherTab, { serverId: child.serverId, endpoint: "Via" });
        });

        await test.step("One tab adds a direct connection, then the gateway unlists the child", async () => {
          await openSettings(page);
          await addDirectHostFromSettings(page, { host: "127.0.0.1", port: child.port });
          await clickSettingsBackToWorkspace(page);
          await gatewayClient.removeHost(registrationId);
          await expect
            .poll(() => savedConnectionTypes(otherTab, child.serverId))
            .toEqual(["directTcp"]);
        });

        const direct = { serverId: child.serverId, endpoint: `localhost:${child.port}` };
        await waitForConnectedHost(page, direct);
        await waitForConnectedHost(otherTab, direct);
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
