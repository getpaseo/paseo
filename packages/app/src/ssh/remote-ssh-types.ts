import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client";
import type { RemoteSshHostConnection } from "@/types/host-connection";
import type { HostKeyStatus, TrustedHostKey } from "./known-hosts";

export type RemoteSshTarget = Pick<
  RemoteSshHostConnection,
  "host" | "sshPort" | "daemonPort" | "identityFile"
>;

/** The daemon client's URL and transport for a host reached through the app's own SSH tunnel. */
export interface SshTunnelClientTransport {
  url: string;
  transportFactory: DaemonTransportFactory;
}

/** What the user confirms before a connection link adds an SSH host. */
export interface SshConnectionLinkReview {
  /** `user@host`, with the port when it is not 22. */
  destination: string;
  hostKey: TrustedHostKey;
  /** Whether the app trusts this host key already, another key for this host, or none. */
  hostKeyStatus: HostKeyStatus["kind"];
  includesLoginKey: boolean;
}

export interface DeviceSshKeySummary {
  /** The line to add to `~/.ssh/authorized_keys` on a host. */
  authorizedKey: string;
  fingerprint: string;
}
