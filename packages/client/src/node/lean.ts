import { createNodeDeflateRawCodec } from "@getpaseo/protocol/node-frame-codec";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { DaemonClientCore, type DaemonClientConfig } from "../daemon-client-core.js";
import { leanProtocolCodec } from "../daemon-protocol-codec-lean.js";
import { HostTransportBudget } from "./buffering.js";
import { createHostTransportFactory, type HostTransportOptions } from "./transport.js";

export { parseHostTarget };
export { HostTransportBudget } from "./buffering.js";
export { createHostTransportFactory, type HostTransportOptions } from "./transport.js";
export type { HostTransportSpec } from "@getpaseo/protocol/host-target";
export type { DaemonTransport } from "../daemon-client-transport-types.js";
export type { SshTunnel, SshTunnelOptions } from "./ssh-tunnel.js";
export { createSshTunnel, resolveSshFailureDetail } from "./ssh-tunnel.js";
export { DaemonClientCore };
export { getDaemonHelloRejection } from "../daemon-client-core.js";
export {
  CLIENT_KEYPAIR_FILENAME,
  createFileDeviceKeyStore,
  type FileDeviceKeyStoreInput,
} from "./device-key-store.js";
export {
  createTerminalActions,
  type PaseoTerminal,
  type PaseoTerminalActions,
} from "../terminals/index.js";
export {
  listPluginCommands,
  runPluginCommand,
  type PluginCommandDescriptor,
} from "./plugin-commands.js";

/**
 * Node host client that uses envelope-level protocol parsing instead of loading
 * the 11.5 MB AOT validator, full Zod message schemas, or relay E2EE upfront.
 * Relay E2EE is still loaded dynamically when connecting to a pairing offer.
 */
export function createLeanHostClient(
  connection: string,
  config: Omit<DaemonClientConfig, "url"> & Pick<HostTransportOptions, "webSocketAgent" | "sshEnv">,
  budget?: HostTransportBudget,
): DaemonClientCore {
  const target = parseHostTarget(connection);
  const { webSocketAgent, sshEnv, transportFactory, ...clientConfig } = config;
  return new DaemonClientCore({
    ...clientConfig,
    frameCodecs: clientConfig.frameCodecs ?? [createNodeDeflateRawCodec()],
    protocolCodec: clientConfig.protocolCodec ?? leanProtocolCodec,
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
