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

import { createNodeDeflateRawCodec } from "@getpaseo/protocol/node-frame-codec";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { DaemonClient, type DaemonClientConfig } from "../daemon-client.js";
import { HostTransportBudget } from "./buffering.js";
import { createHostTransportFactory, type HostTransportOptions } from "./transport.js";

export function createHostClient(
  connection: string,
  config: Omit<DaemonClientConfig, "url"> & Pick<HostTransportOptions, "webSocketAgent" | "sshEnv">,
  budget?: HostTransportBudget,
): DaemonClient {
  const target = parseHostTarget(connection);
  const { webSocketAgent, sshEnv, transportFactory, ...clientConfig } = config;
  return new DaemonClient({
    ...clientConfig,
    frameCodecs: clientConfig.frameCodecs ?? [createNodeDeflateRawCodec()],
    url: "ws://host-connector/ws",
    ...(target.password ? { password: target.password } : {}),
    ...(target.kind === "socket" && target.invite && clientConfig.invite === undefined
      ? { invite: target.invite }
      : {}),
    ...(target.kind === "socket" && target.offer
      ? {
          serverId: clientConfig.serverId ?? target.offer.serverId,
          pinnedDaemonPublicKeyB64:
            clientConfig.pinnedDaemonPublicKeyB64 ?? target.offer.daemonPublicKeyB64,
        }
      : {}),
    transportFactory:
      transportFactory ??
      createHostTransportFactory(connection, budget, { webSocketAgent, sshEnv }),
  });
}
