import {
  createHostTransportFactory,
  parseHostTarget,
  type HostTransportSpec,
} from "@getpaseo/client/node/lean";
import {
  openTunnelOnTransport,
  type TunnelWireConnection,
} from "@getpaseo/client/internal/node-network-tunnel";
import { resolveLocalTransportSocketPath } from "../../../daemon/local-transport.js";
import { buildSshSpawnEnv } from "../../../daemon/ssh-proxy.js";

export { type TunnelWireConnection } from "@getpaseo/client/internal/node-network-tunnel";

export interface OpenTunnelWireInput {
  target: HostTransportSpec;
  ticket: string;
  timeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const TRANSPORT_URL = "ws://host-connector/ws";

export async function resolveTunnelTarget(
  target: HostTransportSpec,
  resolvePipePath: typeof resolveLocalTransportSocketPath = resolveLocalTransportSocketPath,
): Promise<HostTransportSpec> {
  if (typeof target === "string") return target;
  const parsed = parseHostTarget(target.via);
  if (parsed.kind !== "socket" || !parsed.socketPath || !parsed.description.startsWith("pipe://")) {
    return target;
  }
  const refreshed = await resolvePipePath({
    transportType: "pipe",
    transportPath: parsed.socketPath,
    ...(target.originServerId ? { serverId: target.originServerId } : {}),
  });
  if (refreshed === parsed.socketPath) return target;
  return { ...target, via: `pipe://${refreshed}` };
}

export async function openTunnelWireConnection(
  input: OpenTunnelWireInput,
): Promise<TunnelWireConnection> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const target = await resolveTunnelTarget(input.target);
  const transport = createHostTransportFactory(target, undefined, {
    sshEnv: buildSshSpawnEnv(),
    connectTimeoutMs: timeoutMs,
  })({ url: TRANSPORT_URL });
  return await openTunnelOnTransport(transport, { ticket: input.ticket, timeoutMs });
}
