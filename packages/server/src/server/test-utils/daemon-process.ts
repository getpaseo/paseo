// A real test daemon in its own Node process, for packages that cannot compile the daemon's source.
//
// argv: <JSON createTestPaseoDaemon options>
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
import { daemonProcessOptionsSchema, type DaemonProcessReady } from "./daemon-process-contract.js";
import { createTestPaseoDaemon } from "./paseo-daemon.js";

const options = daemonProcessOptionsSchema.parse(JSON.parse(process.argv[2] ?? "{}"));
const daemon = await createTestPaseoDaemon(options);
const { publicKeyB64 } = await loadOrCreateDaemonKeyPair(daemon.paseoHome);
const ready: DaemonProcessReady = {
  port: daemon.port,
  serverId: daemon.daemon.getServerId(),
  daemonPublicKeyB64: publicKeyB64,
};
process.send?.(ready);
// The parent disconnects to stop the daemon, which also covers a parent that died.
await new Promise<void>((resolve) => {
  process.once("disconnect", resolve);
  process.once("SIGTERM", resolve);
});
await daemon.close();
process.exit(0);
