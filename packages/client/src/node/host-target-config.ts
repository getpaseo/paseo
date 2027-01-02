import { createNodeDeflateRawCodec } from "@getpaseo/protocol/node-frame-codec";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import type { DaemonClientConfig } from "../daemon-client-core.js";
import type { HostTransportBudget } from "./buffering.js";
import { createHostTransportFactory, type HostTransportOptions } from "./transport.js";

export type HostClientConfig = Omit<DaemonClientConfig, "url"> &
  Pick<HostTransportOptions, "webSocketAgent" | "sshEnv">;

/** Turns a host connection string and the caller's own settings into a full client config. */
export function resolveHostClientConfig(
  connection: string,
  config: HostClientConfig,
  budget?: HostTransportBudget,
): DaemonClientConfig {
  const target = parseHostTarget(connection);
  const { webSocketAgent, sshEnv, transportFactory, hostAuth, ...clientConfig } = config;
  if ((target.pair || target.signingKeyB64) && !hostAuth) {
    throw new Error("This link pairs two hosts. A client cannot sign in with it.");
  }
  return {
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
    ...(hostAuth
      ? {
          hostAuth: {
            ...hostAuth,
            listenerSigningKeyB64: hostAuth.listenerSigningKeyB64 ?? target.signingKeyB64,
          },
        }
      : {}),
    transportFactory:
      transportFactory ??
      createHostTransportFactory(connection, budget, { webSocketAgent, sshEnv }),
  };
}
