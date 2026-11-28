import type { ByteSocket, HostKey, HostKeyName, SshClient } from "@workeryard/undershell";
import type { SshKeyPair } from "./ed25519-key";
import {
  checkHostKey,
  findTrustedHostKey,
  knownHostName,
  type HostKeyStatus,
  type KnownHostsStore,
  type TrustedHostKey,
} from "./known-hosts";

type Undershell = typeof import("@workeryard/undershell");

/** Who to log in as, and where. The app has no `~/.ssh/config`, so the user name is required. */
export interface SshDestination {
  username: string;
  hostname: string;
  port: number;
}

/** An account and the daemon reached through it, which a connection link's login key is for. */
export interface PairingKeySlot {
  destination: SshDestination;
  daemonPort: number;
}

export interface SshTunnelDependencies {
  /** undershell, loaded only once Web Crypto is in place: it reads `crypto.subtle` on load. */
  loadUndershell(): Promise<Undershell>;
  connectSocket(hostname: string, port: number): Promise<ByteSocket>;
  loadDeviceKey(): Promise<SshKeyPair>;
  /** The login key a connection link brought for this account and daemon, if one did. */
  loadPairingKey(slot: PairingKeySlot): Promise<SshKeyPair | null>;
  knownHosts: KnownHostsStore;
}

/** A channel to the daemon's port on the host, and the connection it rides on. */
export interface SshTunnel {
  channel: ByteSocket;
  close(): Promise<void>;
}

export interface SshHostKeyInspection {
  hostKey: TrustedHostKey;
  status: HostKeyStatus;
}

export class SshUsernameRequiredError extends Error {
  override name = "SshUsernameRequiredError";
  constructor(readonly host: string) {
    super(`Include the user name in the SSH host, as in user@${host}`);
  }
}

/** No key has been trusted for this host: the add-host flow asks the user first. */
export class SshHostKeyNotTrustedError extends Error {
  override name = "SshHostKeyNotTrustedError";
  constructor(readonly knownHost: string) {
    super(`The host key of ${knownHost} is not trusted yet. Add the host again to check it.`);
  }
}

export class SshHostKeyChangedError extends Error {
  override name = "SshHostKeyChangedError";
  constructor(
    readonly knownHost: string,
    readonly presented: TrustedHostKey,
    readonly trusted: TrustedHostKey,
  ) {
    super(
      `The host key of ${knownHost} is SHA256:${presented.fingerprint}, not the trusted ` +
        `SHA256:${trusted.fingerprint}. Someone could be intercepting the connection.`,
    );
  }
}

export class SshDeviceKeyRefusedError extends Error {
  override name = "SshDeviceKeyRefusedError";
  constructor(readonly destination: SshDestination) {
    super(
      `${destination.username}@${destination.hostname} did not accept this device's SSH keys. ` +
        "Add the device key to ~/.ssh/authorized_keys on the host, or pair it again.",
    );
  }
}

export class SshForwardRefusedError extends Error {
  override name = "SshForwardRefusedError";
  constructor(
    readonly daemonPort: number,
    detail: string,
  ) {
    super(
      `The SSH host would not connect to the daemon on 127.0.0.1:${daemonPort} (${detail}). ` +
        "Check that the daemon is running and that the SSH server allows TCP forwarding.",
    );
  }
}

/** A key file is read by OpenSSH on a desktop; the app's own client logs in with its own keys. */
export class SshIdentityFileUnsupportedError extends Error {
  override name = "SshIdentityFileUnsupportedError";
  constructor() {
    super("This app logs in with its own SSH keys and cannot use a key file.");
  }
}

/** Remote SSH needs the desktop app, or a device whose app can open TCP sockets. */
export class SshTunnelUnavailableError extends Error {
  override name = "SshTunnelUnavailableError";
  constructor() {
    super("Remote SSH is not available on this device.");
  }
}

const DEFAULT_SSH_PORT = 22;
const CONNECT_TIMEOUT_MS = 15_000;
const KEEPALIVE = { intervalMs: 15_000, maxMissed: 3 };

export function parseSshDestination(host: string, sshPort: number | undefined): SshDestination {
  const at = host.lastIndexOf("@");
  if (at <= 0 || at === host.length - 1) throw new SshUsernameRequiredError(host);
  return {
    username: host.slice(0, at),
    hostname: host.slice(at + 1),
    port: sshPort ?? DEFAULT_SSH_PORT,
  };
}

function trustedHostKeyOf(key: HostKey): TrustedHostKey {
  return { algorithm: key.algorithm, fingerprint: key.fingerprint, publicKey: key.publicKey };
}

/**
 * The client's host key algorithms with the trusted key's first, so a host that has several keys
 * shows the one that was trusted rather than the client's favourite.
 */
export function preferTrustedHostKey(
  all: readonly HostKeyName[],
  trusted: TrustedHostKey,
): HostKeyName[] {
  const names: readonly string[] =
    trusted.algorithm === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256"] : [trusted.algorithm];
  return [
    ...all.filter((name) => names.includes(name)),
    ...all.filter((name) => !names.includes(name)),
  ];
}

/** Reads the host's key the way `ssh-keyscan` does, and says whether it is the trusted one. */
export async function inspectHostKey(
  destination: SshDestination,
  deps: Pick<SshTunnelDependencies, "loadUndershell" | "connectSocket" | "knownHosts">,
): Promise<SshHostKeyInspection> {
  const undershell = await deps.loadUndershell();
  const socket = await deps.connectSocket(destination.hostname, destination.port);
  const { hostKey } = await undershell.readHostKey(socket);
  const presented = trustedHostKeyOf(hostKey);
  const name = knownHostName(destination.hostname, destination.port);
  return { hostKey: presented, status: await checkHostKey(deps.knownHosts, name, presented) };
}

/** Logs in with the device key and opens a channel to the daemon's loopback port. */
export async function openSshTunnel(
  destination: SshDestination,
  daemonPort: number,
  deps: SshTunnelDependencies,
): Promise<SshTunnel> {
  const name = knownHostName(destination.hostname, destination.port);
  const [undershell, deviceKey, pairingKey, trusted] = await Promise.all([
    deps.loadUndershell(),
    deps.loadDeviceKey(),
    deps.loadPairingKey({ destination, daemonPort }),
    findTrustedHostKey(deps.knownHosts, name),
  ]);
  if (trusted === null) throw new SshHostKeyNotTrustedError(name);

  const socket = await deps.connectSocket(destination.hostname, destination.port);
  let client: SshClient;
  try {
    client = await undershell.SshClient.connect({
      socket,
      username: destination.username,
      // A key made for this host goes first: it is the one its authorized_keys line was added for.
      auth: [pairingKey, deviceKey]
        .filter((key) => key !== null)
        .map((key) => ({ kind: "privateKey" as const, privateKey: key.privateKey })),
      verifyHostKey(key) {
        if (key.fingerprint !== trusted.fingerprint) {
          throw new SshHostKeyChangedError(name, trustedHostKeyOf(key), trusted);
        }
        return true;
      },
      algorithms: { hostKey: preferTrustedHostKey(undershell.HOST_KEYS, trusted) },
      keepalive: KEEPALIVE,
      timeoutMs: CONNECT_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof undershell.AuthenticationError) {
      throw new SshDeviceKeyRefusedError(destination);
    }
    throw error;
  }

  try {
    const channel = await client.forward("127.0.0.1", daemonPort);
    return { channel, close: () => client.close() };
  } catch (error) {
    await client.close();
    if (error instanceof undershell.ChannelOpenError) {
      throw new SshForwardRefusedError(daemonPort, error.message);
    }
    throw error;
  }
}
