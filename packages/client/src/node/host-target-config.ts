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
  /** The signing key of the host with this server ID, when the two are paired already. */
  pairedSigningKeyB64?: (serverId: string) => string | undefined;
}

export type HostClientConfig = Omit<DaemonClientConfig, "url" | "hostAuth"> &
  Pick<HostTransportOptions, "webSocketAgent" | "sshEnv"> & {
    /** Lets a daemon sign in with its key to a host it is paired with, or that its link pairs. */
    dialingHost?: DialingHost;
  };

/** `hello.proof` takes no longer label. */
const MAX_LABEL_LENGTH = 128;

/** Turns a host connection string and the caller's own settings into a full client config. */
export function resolveHostClientConfig(input: {
  connection: string;
  config: HostClientConfig;
  budget?: HostTransportBudget;
}): DaemonClientConfig {
  const { connection, budget } = input;
  const target = parseHostTarget(connection);
  const { webSocketAgent, sshEnv, transportFactory, dialingHost, ...clientConfig } = input.config;
  const offer = target.kind === "socket" ? target.offer : undefined;
  const serverId = clientConfig.serverId ?? offer?.serverId;
  const hostAuth = resolveHostAuth({ link: target, serverId, dialer: dialingHost });
  return {
    ...clientConfig,
    frameCodecs: clientConfig.frameCodecs ?? [createNodeDeflateRawCodec()],
    url: "ws://host-connector/ws",
    ...(target.password ? { password: target.password } : {}),
    ...(target.kind === "socket" && target.invite && clientConfig.invite === undefined
      ? { invite: target.invite }
      : {}),
    ...(offer
      ? {
          serverId,
          pinnedDaemonPublicKeyB64:
            clientConfig.pinnedDaemonPublicKeyB64 ?? offer.daemonPublicKeyB64,
        }
      : {}),
    ...(hostAuth ? { hostAuth } : {}),
    transportFactory:
      transportFactory ??
      createHostTransportFactory(connection, budget, { webSocketAgent, sshEnv }),
  };
}

/** How a link is signed in to as a host, or `undefined` when it is not one between two hosts. */
function resolveHostAuth(input: {
  link: HostPairingLink;
  /** The host the link leads to, when that is known before dialing. */
  serverId?: string;
  dialer?: DialingHost;
}): HostAuth | undefined {
  const { link, serverId, dialer } = input;
  const pairedAtStart =
    serverId === undefined ? undefined : dialer?.pairedSigningKeyB64?.(serverId);
  if (!link.pair && !link.signingKeyB64 && !pairedAtStart) return undefined;
  if (!dialer) throw new Error("This link pairs two hosts. A client cannot sign in with it.");
  return {
    signingKey: dialer.signingKey,
    knownSigningKeysB64: (listenerServerId) => {
      // A pairing that ends while this client runs must not leave it without a key to expect.
      const paired = dialer.pairedSigningKeyB64?.(listenerServerId) ?? pairedAtStart;
      // A token is meant for the key its link names. Without one, the paired key outlives the link.
      const keys = link.pair ? [paired, link.signingKeyB64] : [paired ?? link.signingKeyB64];
      return keys.filter((key) => key !== undefined);
    },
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
