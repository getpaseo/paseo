export { createHostChannelTransport } from "../hosts/index.js";
export { HostTransportBudget } from "./buffering.js";
export { parseHostTarget } from "@getpaseo/protocol/host-target";
export type { SshTunnel, SshTunnelOptions } from "./ssh-tunnel.js";
export { createSshTunnel, resolveSshFailureDetail } from "./ssh-tunnel.js";
export { createHostTransportFactory, type HostTransportOptions } from "./transport.js";
export type { HostTransportSpec } from "@getpaseo/protocol/host-target";
export type { DaemonTransport } from "../daemon-client-transport-types.js";
export { createLeanHostClient } from "./lean.js";
export {
  CLIENT_KEYPAIR_FILENAME,
  createFileDeviceKeyStore,
  type FileDeviceKeyStoreInput,
} from "./device-key-store.js";
export {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
} from "../device-auth.js";

import { DaemonClient } from "../daemon-client.js";
import type { HostTransportBudget } from "./buffering.js";
import { resolveHostClientConfig, type HostClientConfig } from "./host-target-config.js";

export type { DialingHost } from "./host-target-config.js";

export function createHostClient(
  connection: string,
  config: HostClientConfig,
  budget?: HostTransportBudget,
): DaemonClient {
  return new DaemonClient(resolveHostClientConfig({ connection, config, budget }));
}
