import { test } from "../support/fixtures";
import { installHostRpcScenario } from "../support/helpers/plugin-host-rpc";

test("plugin client calls its own plugin on another connected host", async ({ page }) => {
  test.setTimeout(120_000);
  const scenario = await installHostRpcScenario(page);
  try {
    await scenario.expectHosts([
      "Primary:connected:other-device",
      "Secondary:connected:other-device",
    ]);
    await scenario.call("default", "Answered by Primary");
    await scenario.call("Secondary", "Answered by Secondary");
    await scenario.call("Primary", "Answered by Primary");
    await scenario.call("missing", "Plugin host-rpc is not installed on Paseo host: missing");
    await page.screenshot({ path: test.info().outputPath("host-rpc.png") });
    await scenario.disconnectSecondary();
    await scenario.expectHosts(["Secondary:disconnected:other-device"]);
    await scenario.call("Secondary", `Paseo host is disconnected: ${scenario.serverId}`);
    await scenario.call("Primary", "Answered by Primary");
  } finally {
    await scenario.close();
  }
});
