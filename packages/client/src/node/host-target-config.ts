import { createNodeDeflateRawCodec } from "@getpaseo/protocol/node-frame-codec";
import type { HostPairingLink } from "@getpaseo/protocol/host-pairing-link";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import type { DaemonClientConfig } from "../daemon-client-core.js";
import type { DeviceKeypair } from "../device-auth.js";
import type { HostAuth } from "../host-auth.js";
import type { HostTransportBudget } from "./buffering.js";
import { createHostTransportFactory, type HostTransportOptions } from "./transport.js";

/** The daemon that dials, as the host it reaches gets to know it. */
export interface DialingHost {
  signingKey: DeviceKeypair;
  serverId: string;
  label: string;
  /** The signing key of the host it dials, when the two are paired already. */
  pairedSigningKeyB64?: string;
}

export type HostClientConfig = Omit<DaemonClientConfig, "url" | "hostAuth"> &
  Pick<HostTransportOptions, "webSocketAgent" | "sshEnv"> & {
    /** Lets a daemon sign in with its key to a host it is paired with, or that its link pairs. */
    dialingHost?: DialingHost;
  };

/** `hello.proof` takes no longer label. */
const MAX_LABEL_LENGTH = 128;

/** Turns a host connection string and the caller's own settings into a full client config. */
export function resolveHostClientConfig(
  connection: string,
  config: HostClientConfig,
  budget?: HostTransportBudget,
): DaemonClientConfig {
  const target = parseHostTarget(connection);
  const { webSocketAgent, sshEnv, transportFactory, dialingHost, ...clientConfig } = config;
  const hostAuth = resolveHostAuth(target, dialingHost);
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
    ...(hostAuth ? { hostAuth } : {}),
    transportFactory:
      transportFactory ??
      createHostTransportFactory(connection, budget, { webSocketAgent, sshEnv }),
  };
}

/** How a link is signed in to as a host, or `undefined` when it is not one between two hosts. */
function resolveHostAuth(link: HostPairingLink, dialer?: DialingHost): HostAuth | undefined {
  const paired = dialer?.pairedSigningKeyB64;
  // A token is meant for the key its link names. Without one, a paired host's key outlives the link.
  const keys = link.pair ? [paired, link.signingKeyB64] : [paired ?? link.signingKeyB64];
  const listenerSigningKeysB64 = keys.filter((key) => key !== undefined);
  if (!link.pair && listenerSigningKeysB64.length === 0) return undefined;
  if (!dialer) throw new Error("This link pairs two hosts. A client cannot sign in with it.");
  return {
    signingKey: dialer.signingKey,
    listenerSigningKeysB64,
    ...(link.pair
      ? {
          pairing: {
            token: link.pair,
            serverId: dialer.serverId,
            label: dialer.label.slice(0, MAX_LABEL_LENGTH),
          },
        }
      : {}),
  };
}
