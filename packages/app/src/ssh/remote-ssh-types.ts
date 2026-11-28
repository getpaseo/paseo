import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client";
import type { RemoteSshHostConnection } from "@/types/host-connection";

export type RemoteSshTarget = Pick<RemoteSshHostConnection, "host" | "sshPort" | "daemonPort">;

/** The daemon client's URL and transport for a host reached through the app's own SSH tunnel. */
export interface SshTunnelClientTransport {
  url: string;
  transportFactory: DaemonTransportFactory;
}

export interface DeviceSshKeySummary {
  /** The line to add to `~/.ssh/authorized_keys` on a host. */
  authorizedKey: string;
  fingerprint: string;
}
