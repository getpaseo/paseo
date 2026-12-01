import {
  createHostTransportFactory,
  type HostTransportOptions,
  type HostTransportSpec,
} from "@getpaseo/client/node/lean";
import {
  openTunnelOnTransport,
  type TunnelWireConnection,
} from "@getpaseo/client/internal/node-network-tunnel";
import { buildSshSpawnEnv } from "../../../daemon/ssh-proxy.js";

export {
  TunnelHandshakeError,
  type TunnelWireConnection,
} from "@getpaseo/client/internal/node-network-tunnel";

/** Returns the desktop-managed daemon's local credential when `listen` is that daemon. */
export type LocalCredentialReader = NonNullable<HostTransportOptions["localCredential"]>;

export interface OpenTunnelWireInput {
  target: HostTransportSpec;
  ticket: string;
  timeoutMs?: number;
  localCredential?: LocalCredentialReader;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const TRANSPORT_URL = "ws://host-connector/ws";

export async function openTunnelWireConnection(
  input: OpenTunnelWireInput,
): Promise<TunnelWireConnection> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const transport = createHostTransportFactory(input.target, undefined, {
    sshEnv: buildSshSpawnEnv(),
    connectTimeoutMs: timeoutMs,
    ...(input.localCredential ? { localCredential: input.localCredential } : {}),
  })({ url: TRANSPORT_URL });
  return await openTunnelOnTransport(transport, { ticket: input.ticket, timeoutMs });
}
