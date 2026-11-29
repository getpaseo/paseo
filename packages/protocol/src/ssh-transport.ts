export const DEFAULT_SSH_DAEMON_PORT = 6767;

export interface SshTransportTarget {
  host: string;
  sshPort?: number;
  daemonPort: number;
  /**
   * The only key OpenSSH logs in with, on the machine that runs `ssh`: an absolute path or one
   * under `~/`. Without it, OpenSSH chooses keys from its config and agent as usual.
   */
  identityFile?: string;
}

export function validatePort(value: string | number, label: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be between 1 and 65535`);
  }
  return port;
}

export function validateSshHost(host: string): string {
  const normalized = host.trim();
  if (!normalized) throw new Error("SSH host is required");
  if (/\s/u.test(normalized) || normalized.startsWith("-")) {
    throw new Error("SSH host is invalid");
  }
  return normalized;
}

/**
 * A key file path OpenSSH reads the same way from any working directory: absolute, under `~/`, or
 * a Windows drive path.
 */
export function validateSshIdentityFile(path: string): string {
  const normalized = path.trim();
  if (!normalized) throw new Error("SSH key file is required");
  if ([...normalized].some((character) => character.charCodeAt(0) < 0x20)) {
    throw new Error("SSH key file is invalid");
  }
  if (!/^(\/|~\/|[A-Za-z]:[\\/])/u.test(normalized)) {
    throw new Error("SSH key file must be an absolute path or start with ~/");
  }
  return normalized;
}

const SSH_TARGET_OPTIONS = new Set(["daemonPort", "identityFile"]);

export function parseSshTransportUri(value: string): SshTransportTarget {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error("Invalid SSH host URI", { cause: error });
  }

  if (url.protocol !== "ssh:" || url.password || (url.pathname !== "" && url.pathname !== "/")) {
    throw new Error("Invalid SSH host URI");
  }
  if (url.hash) throw new Error("SSH host URI does not support fragments");

  for (const key of url.searchParams.keys()) {
    if (!SSH_TARGET_OPTIONS.has(key)) throw new Error(`Unsupported SSH host option: ${key}`);
  }
  const daemonPorts = url.searchParams.getAll("daemonPort");
  if (daemonPorts.length > 1) throw new Error("daemonPort may only be specified once");
  const identityFiles = url.searchParams.getAll("identityFile");
  if (identityFiles.length > 1) throw new Error("identityFile may only be specified once");

  const urlHostname = url.hostname;
  const hostname = validateSshHost(
    urlHostname.startsWith("[") && urlHostname.endsWith("]")
      ? urlHostname.slice(1, -1)
      : urlHostname,
  );
  const username = decodeURIComponent(url.username);
  const host = validateSshHost(username ? `${username}@${hostname}` : hostname);
  return {
    host,
    ...(url.port ? { sshPort: validatePort(url.port, "SSH port") } : {}),
    daemonPort:
      daemonPorts[0] === undefined
        ? DEFAULT_SSH_DAEMON_PORT
        : validatePort(daemonPorts[0], "Daemon port"),
    ...(identityFiles[0] === undefined
      ? {}
      : { identityFile: validateSshIdentityFile(identityFiles[0]) }),
  };
}

export function buildSshTunnelArgs(target: SshTransportTarget): string[] {
  const host = validateSshHost(target.host);
  const daemonPort = validatePort(target.daemonPort, "Daemon port");
  const args = [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ExitOnForwardFailure=yes",
  ];
  if (target.sshPort !== undefined) {
    args.push("-p", String(validatePort(target.sshPort, "SSH port")));
  }
  if (target.identityFile !== undefined) {
    // Only this key: an agent's or config's key accepted first would bypass a key restricted to
    // the daemon's port, and a restricted key's forced command must not meet an ordinary login.
    args.push("-o", "IdentitiesOnly=yes", "-i", validateSshIdentityFile(target.identityFile));
  }
  args.push("-W", `127.0.0.1:${daemonPort}`, host);
  return args;
}

/** The host key types the app's SSH client verifies. */
const SSH_HOST_KEY_TYPES = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
] as const;

export type SshHostKeyType = (typeof SSH_HOST_KEY_TYPES)[number];

/** A public key as an OpenSSH line holds it: the type, then the base64 blob. */
export interface SshPublicKey {
  type: SshHostKeyType;
  base64: string;
}

/** An Ed25519 login key, as the base64url of its 32-byte seed (a JWK's `d`). */
export interface SshLinkPrivateKey {
  type: "ssh-ed25519";
  seed: string;
}

/**
 * Adds an SSH host in one step, as a QR code or link from a tool that can already reach the
 * host: the host's key, so the app trusts it without asking, and optionally the daemon password
 * and a login key for this host alone. The link is a secret when it holds either.
 */
export interface SshConnectionLink {
  target: SshTransportTarget;
  hostKey: SshPublicKey;
  password?: string;
  privateKey?: SshLinkPrivateKey;
}

const SSH_LINK_MARKER = "#ssh=";
const SSH_LINK_OPTIONS = new Set(["daemonPort", "hostKey", "password", "key"]);
const DEFAULT_APP_BASE_URL = "https://app.paseo.sh";

export function isSshConnectionLink(input: string): boolean {
  return input.includes(SSH_LINK_MARKER);
}

function isSshHostKeyType(value: string): value is SshHostKeyType {
  return SSH_HOST_KEY_TYPES.some((type) => type === value);
}

function singleOption(url: URL, key: string): string | undefined {
  const values = url.searchParams.getAll(key);
  if (values.length > 1) throw new Error(`${key} may only be specified once`);
  return values[0];
}

function parseSshPublicKey(value: string): SshPublicKey {
  const match = /^(\S+) ([A-Za-z0-9+/]+={0,2})(?: .*)?$/.exec(value.trim());
  if (!match || !isSshHostKeyType(match[1])) {
    throw new Error("SSH connection link has an invalid host key");
  }
  return { type: match[1], base64: match[2] };
}

function parseSshLinkPrivateKey(value: string): SshLinkPrivateKey {
  const match = /^ssh-ed25519:([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) throw new Error("SSH connection link has an invalid login key");
  return { type: "ssh-ed25519", seed: match[1] };
}

/** Reads a link's `#ssh=` fragment: `ssh://user@host[:port]?daemonPort=…&hostKey=…&password=…&key=…`. */
export function parseSshConnectionLink(input: string): SshConnectionLink {
  const trimmed = input.trim();
  const markerIndex = trimmed.indexOf(SSH_LINK_MARKER);
  if (markerIndex < 0) throw new Error("Missing #ssh= fragment");
  let url: URL;
  try {
    url = new URL(decodeURIComponent(trimmed.slice(markerIndex + SSH_LINK_MARKER.length)));
  } catch (error) {
    throw new Error("Invalid SSH connection link", { cause: error });
  }
  for (const key of url.searchParams.keys()) {
    if (!SSH_LINK_OPTIONS.has(key)) throw new Error(`Unsupported SSH link option: ${key}`);
  }
  const hostKey = singleOption(url, "hostKey");
  if (!hostKey) throw new Error("SSH connection link requires the host key");
  const password = singleOption(url, "password");
  const privateKey = singleOption(url, "key");

  const transportUrl = new URL(url.toString());
  for (const key of ["hostKey", "password", "key"]) transportUrl.searchParams.delete(key);
  const target = parseSshTransportUri(transportUrl.toString());
  if (!target.host.includes("@")) throw new Error("SSH connection link requires a user name");

  return {
    target,
    hostKey: parseSshPublicKey(hostKey),
    ...(password ? { password } : {}),
    ...(privateKey ? { privateKey: parseSshLinkPrivateKey(privateKey) } : {}),
  };
}

/** The link `parseSshConnectionLink` reads back, under the app's base URL. */
export function buildSshConnectionLink(
  link: SshConnectionLink,
  appBaseUrl: string = DEFAULT_APP_BASE_URL,
): string {
  const host = validateSshHost(link.target.host);
  const at = host.lastIndexOf("@");
  if (at <= 0) throw new Error("SSH connection link requires a user name");
  const hostname = host.slice(at + 1);
  const authority = `${encodeURIComponent(host.slice(0, at))}@${hostname.includes(":") ? `[${hostname}]` : hostname}`;
  const port =
    link.target.sshPort === undefined ? "" : `:${validatePort(link.target.sshPort, "SSH port")}`;
  const url = new URL(`ssh://${authority}${port}`);
  if (link.target.daemonPort !== DEFAULT_SSH_DAEMON_PORT) {
    url.searchParams.set("daemonPort", String(validatePort(link.target.daemonPort, "Daemon port")));
  }
  url.searchParams.set("hostKey", `${link.hostKey.type} ${link.hostKey.base64}`);
  if (link.password) url.searchParams.set("password", link.password);
  if (link.privateKey)
    url.searchParams.set("key", `${link.privateKey.type}:${link.privateKey.seed}`);
  return `${appBaseUrl.replace(/\/$/, "")}/${SSH_LINK_MARKER}${encodeURIComponent(url.toString())}`;
}
