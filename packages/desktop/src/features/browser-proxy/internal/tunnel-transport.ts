import {
  openTunnelWireConnection as openWire,
  type OpenTunnelWireInput,
} from "@getpaseo/client/node/network-tunnel";
import { buildSshSpawnEnv } from "../../../daemon/ssh-proxy.js";

export {
  TunnelHandshakeError,
  type LocalCredentialReader,
  type OpenTunnelWireInput,
  type TunnelWireConnection,
} from "@getpaseo/client/node/network-tunnel";

export function openTunnelWireConnection(input: OpenTunnelWireInput) {
  return openWire({ ...input, sshEnv: buildSshSpawnEnv() });
}
