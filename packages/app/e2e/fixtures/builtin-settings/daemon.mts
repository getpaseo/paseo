import { BuiltinPluginLoader } from "../../../../server/src/server/plugins/builtin/index.js";
import { createTestPaseoDaemon } from "../../../../server/src/server/test-utils/paseo-daemon.js";
import { DaemonClient } from "../../../../server/src/server/test-utils/daemon-client.js";
import assert from "node:assert/strict";
import pino from "pino";

const [, , root, origin, paseoHomeRoot, daemonVersion] = process.argv;

const daemon = await createTestPaseoDaemon({
  corsAllowedOrigins: [origin!],
  paseoHomeRoot,
  daemonVersion,
  logger: pino({ level: "error" }),
  builtinPlugins: new BuiltinPluginLoader(root, ["builtin-settings"]),
});
const client = new DaemonClient({
  appVersion: daemonVersion,
  url: `ws://127.0.0.1:${daemon.port}/ws`,
});

try {
  await client.connect();
  const plugin = (await client.getPluginCatalog()).find(({ id }) => id === "builtin-settings");
  assert.ok(plugin?.clientBundle, JSON.stringify(await client.getPluginLogs("builtin-settings")));
  assert.deepEqual(await client.listPlugins(), []);
  process.send!({ serverId: client.getLastServerInfoMessage()!.serverId, port: daemon.port });
  await new Promise<void>((resolve) => {
    process.once("disconnect", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  await client.close();
  await daemon.close();
}
