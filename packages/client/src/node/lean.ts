import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { DaemonClientCore } from "../daemon-client-core.js";
import { leanProtocolCodec } from "../daemon-protocol-codec-lean.js";
import type { HostTransportBudget } from "./buffering.js";
import { resolveHostClientConfig, type HostClientConfig } from "./host-target-config.js";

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

/**
 * Node host client that uses envelope-level protocol parsing instead of loading
 * the 11.5 MB AOT validator, full Zod message schemas, or relay E2EE upfront.
 * Relay E2EE is still loaded dynamically when connecting to a pairing offer.
 */
export function createLeanHostClient(
  connection: string,
  config: HostClientConfig,
  budget?: HostTransportBudget,
): DaemonClientCore {
  return new DaemonClientCore({
    ...resolveHostClientConfig({ connection, config, budget }),
    protocolCodec: config.protocolCodec ?? leanProtocolCodec,
  });
}
