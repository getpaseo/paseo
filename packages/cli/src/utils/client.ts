import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import {
  createFileDeviceKeyStore,
  createLeanHostClient,
  parseHostTarget,
  type DaemonClientCore,
} from "@getpaseo/client/node/lean";
import type { HelloClientInfo, HelloClientPlatform } from "@getpaseo/protocol/daemon-clients";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  readDaemonInstance,
  waitForDaemonReady,
  resolvePaseoHome,
  type DaemonInstance,
} from "@getpaseo/server/daemon-files";
import { describeDaemonTarget, type DaemonTarget } from "./daemon-target.js";
export type { DaemonTarget } from "./daemon-target.js";
import {
  normalizeLoopbackToLocalhost,
  parseConnectionUri,
} from "@getpaseo/protocol/daemon-endpoints";
import { getOrCreateCliClientId } from "./client-id.js";
import { resolveCliVersion } from "../version.js";

type DaemonClient = DaemonClientCore;

export interface ConnectOptions {
  target: DaemonTarget;
  timeout?: number;
  instance?: DaemonInstance;
}
export function resolveClientPaseoHome(
  target: DaemonTarget,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return target.kind === "instance" ? target.home : resolvePaseoHome(env);
}
export function defaultConnectTimeout(target: DaemonTarget, directTimeout = 15_000): number {
  if (target.kind === "endpoint") {
    const host = parseHostTarget(target.host);
    if (host.kind === "socket" && host.offer) return 90_000;
  }
  return directTimeout;
}

export function getDaemonHost(options: ConnectOptions): string {
  return describeDaemonTarget(options.target);
}

export function buildDaemonConnectionCommandError(options: ConnectOptions & { error: unknown }) {
  const error = options.error;
  let message = error instanceof Error ? error.message : String(error);
  if (error && typeof error === "object" && "message" in error) message = String(error.message);
  if (options.target.kind === "endpoint")
    message = message.replaceAll(options.target.host, describeDaemonTarget(options.target));
  let code = "DAEMON_UNREACHABLE";
  if (typeof error === "object" && error !== null && "code" in error) code = String(error.code);
  else if (Object.hasOwn(HELLO_REJECTION_CODES, message)) code = HELLO_REJECTION_CODES[message]!;
  return {
    code,
    message: message.startsWith("Cannot connect to daemon at ")
      ? message
      : `Cannot connect to daemon at ${describeDaemonTarget(options.target)}: ${message}`,
    details: describeConnectionRemedy(code, options.target, message),
  };
}

// The client words each hello rejection; these are the ones a CLI user can act on.
const HELLO_REJECTION_CODES: Readonly<Record<string, string>> = {
  "Password required": "AUTH_REQUIRED",
  "Incorrect password": "AUTH_FAILED",
  "Authentication required": "PAIRING_REQUIRED",
  "Device credential rejected": "PAIRING_REQUIRED",
  "Invalid invite": "INVITE_REJECTED",
  "Invite expired": "INVITE_REJECTED",
  "Account revoked": "ACCOUNT_REVOKED",
};

function describeConnectionRemedy(code: string, target: DaemonTarget, message: string): string {
  if (code === "AUTH_REQUIRED")
    return "The daemon requires a password. Set PASEO_PASSWORD and retry.";
  if (code === "PAIRING_REQUIRED")
    return "This daemon only admits paired devices. Ask its owner to run paseo access invite, then connect once with the full link it prints: paseo --host '<link>' ls.";
  if (code === "INVITE_REJECTED")
    return "The invite was already used, has expired, or was revoked. Ask the owner for a new one.";
  if (code === "ACCOUNT_REVOKED")
    return "This account was revoked by the daemon's owner. Ask for a new invite.";
  if (code === "AUTH_FAILED")
    return "The daemon rejected the password. Check PASEO_PASSWORD and retry.";
  if (target.kind === "instance")
    return `Start with: paseo daemon start --home ${JSON.stringify(target.home)}`;
  const tlsUrl =
    message === "Unexpected server response: 400" ? tlsUrlForBareHost(target.host.trim()) : null;
  if (tlsUrl)
    return `The endpoint returned HTTP 400 to a plaintext WebSocket request. If this endpoint uses TLS, use ${tlsUrl}.`;
  return "Check the selected endpoint and credentials. SSH transport does not install or start the daemon.";
}

function tlsUrlForBareHost(host: string): string | null {
  if (host.includes("://")) return null;
  try {
    const parsed = parseHostTarget(host);
    if (parsed.kind !== "socket" || parsed.offer || parsed.socketPath) return null;
    const url = new URL(parsed.url);
    const port = url.port || "80";
    url.protocol = "wss:";
    url.port = port;
    return url.toString();
  } catch {
    return null;
  }
}

export function resolveDaemonPassword(host: string): string | undefined {
  return resolveDaemonPasswordFromTarget(parseHostTarget(host));
}

function resolveDaemonPasswordFromTarget(
  target: ReturnType<typeof parseHostTarget>,
): string | undefined {
  if (target.password) return target.password;
  const fromEnv = process.env.PASEO_PASSWORD;
  return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

export function shouldAttachCliDeviceKeyStore(input: {
  hasOwnerEndpoint: boolean;
  password?: string;
  invite?: string;
}): boolean {
  if (input.hasOwnerEndpoint) return false;
  return Boolean(input.invite) || !input.password;
}

// COMPAT(ownerIpc): added in v0.21.4, remove after 2027-06-15.
// Client-only fallback for authenticating against an already-running pre-IPC daemon
// whose paseo.pid publishes `listen` with no `ownerEndpoint` (status, stop --keep-terminals,
// restart, and Desktop auto-upgrade version probing). New daemons never accept this token.
const LEGACY_LOCAL_CREDENTIAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function readLegacyLocalCredential(home: string): string | undefined {
  try {
    const token = readFileSync(path.join(home, "local-credential"), "utf8").trim();
    return LEGACY_LOCAL_CREDENTIAL_PATTERN.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

function normalizeLegacyTarget(target: string): string | null {
  try {
    const trimmed = target.trim();
    if (trimmed.startsWith("tcp://")) {
      const parsed = parseConnectionUri(trimmed);
      const endpoint = parsed.isIpv6
        ? `[${parsed.host}]:${parsed.port}`
        : `${parsed.host}:${parsed.port}`;
      return normalizeLoopbackToLocalhost(endpoint);
    }
    if (trimmed.startsWith("unix://") || trimmed.startsWith("pipe://")) return trimmed;
    if (trimmed.startsWith("/")) return `unix://${trimmed}`;
    if (trimmed.startsWith("\\\\.\\pipe\\")) return `pipe://${trimmed}`;
    if (/^\d+$/.test(trimmed)) return `localhost:${trimmed}`;
    return normalizeLoopbackToLocalhost(trimmed);
  } catch {
    return null;
  }
}

async function resolveLegacyLocalCredentialForPreIpcEndpoint(
  home: string,
  host: string,
): Promise<string | undefined> {
  const instance = await readDaemonInstance(home).catch(() => null);
  if (!instance || instance.ownerEndpoint || !instance.listen) return undefined;
  const selected = normalizeLegacyTarget(host);
  const listening = normalizeLegacyTarget(instance.listen);
  if (!selected || !listening || selected !== listening) return undefined;
  return readLegacyLocalCredential(home);
}

function mapNodePlatform(platform: NodeJS.Platform): HelloClientPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return "unknown";
}

function mapNodeOsName(platform: NodeJS.Platform): string | undefined {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return undefined;
}

function resolveCliClientInfo(): HelloClientInfo {
  const name = hostname()
    .replace(/\.local$/i, "")
    .trim()
    .slice(0, 128);
  const osName = mapNodeOsName(process.platform);
  return {
    appKind: "cli",
    platform: mapNodePlatform(process.platform),
    ...(name ? { name } : {}),
    ...(osName ? { osName } : {}),
  };
}

async function connectSelectedDaemon(options: ConnectOptions): Promise<DaemonClient> {
  const timeout = options.timeout ?? defaultConnectTimeout(options.target);
  const home = resolveClientPaseoHome(options.target);
  // COMPAT(ownerIpc): added in v0.21.4, remove after 2027-06-15.
  // Already running pre-IPC supervisors publish only listen (no ownerEndpoint).
  // Never retry a failed owner socket over TCP.
  const target =
    options.target.kind === "instance"
      ? await waitForDaemonReady(home, { timeoutMs: timeout, instance: options.instance })
      : { listen: options.target.host, ownerEndpoint: undefined };
  const host = target.ownerEndpoint ?? target.listen;
  const parsedTarget = target.ownerEndpoint ? null : parseHostTarget(host);
  const password = parsedTarget ? resolveDaemonPasswordFromTarget(parsedTarget) : undefined;
  const invite = parsedTarget?.kind === "socket" ? parsedTarget.invite : undefined;
  let legacyLocalCredential: string | undefined;
  if (!target.ownerEndpoint && !password) {
    legacyLocalCredential =
      options.target.kind === "instance"
        ? readLegacyLocalCredential(home)
        : await resolveLegacyLocalCredentialForPreIpcEndpoint(home, host);
  }
  const client = createLeanHostClient(host, {
    clientId: await getOrCreateCliClientId(home),
    clientType: "cli",
    clientInfo: resolveCliClientInfo(),
    appVersion: resolveCliVersion(),
    capabilities: {
      [CLIENT_CAPS.projectlessWorkspaces]: true,
      [CLIENT_CAPS.workspaceArchiveWarnings]: true,
    },
    ...(password ? { password } : {}),
    ...(legacyLocalCredential ? { legacyLocalCredential } : {}),
    // Owner IPC admits without a key; password-only CLI commands stay stateless instead of
    // silently enrolling a lasting device key, while invite and key-auth flows use the key store.
    ...(shouldAttachCliDeviceKeyStore({
      hasOwnerEndpoint: Boolean(target.ownerEndpoint),
      password,
      invite,
    })
      ? { deviceKeyStore: createFileDeviceKeyStore({ paseoHome: home }) }
      : {}),
    connectTimeoutMs: timeout,
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function connectToDaemon(options: ConnectOptions): Promise<DaemonClient> {
  try {
    return await connectSelectedDaemon(options);
  } catch (error) {
    throw buildDaemonConnectionCommandError({ ...options, error });
  }
}

/**
 * Try to connect to the daemon, returns null if connection fails
 */
export async function tryConnectToDaemon(options: ConnectOptions): Promise<DaemonClient | null> {
  try {
    return await connectToDaemon(options);
  } catch {
    return null;
  }
}

/** Minimal agent type for ID resolution */
interface AgentLike {
  id: string;
  title?: string | null;
}

const FULL_AGENT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Resolve an agent ID from a partial ID or name.
 * Supports:
 * - Full ID match
 * - Prefix match (first N characters)
 * - Title/name match (case-insensitive)
 *
 * Returns the full agent ID if found, null otherwise.
 */
export function resolveAgentId(idOrName: string, agents: AgentLike[]): string | null {
  if (!idOrName || agents.length === 0) {
    return null;
  }

  const query = idOrName.toLowerCase();

  // A complete agent UUID is an exact identity, never a name search fallback.
  if (FULL_AGENT_UUID_PATTERN.test(idOrName)) {
    return agents.find((a) => a.id.toLowerCase() === query)?.id ?? null;
  }

  // Try exact ID match first
  const exactMatch = agents.find((a) => a.id === idOrName);
  if (exactMatch) {
    return exactMatch.id;
  }

  // Try ID prefix match
  const prefixMatches = agents.filter((a) => a.id.toLowerCase().startsWith(query));
  if (prefixMatches.length === 1 && prefixMatches[0]) {
    return prefixMatches[0].id;
  }

  // Try title/name match (case-insensitive)
  const titleMatches = agents.filter((a) => a.title?.toLowerCase() === query);
  if (titleMatches.length === 1 && titleMatches[0]) {
    return titleMatches[0].id;
  }

  // Try partial title match
  const partialTitleMatches = agents.filter((a) => a.title?.toLowerCase().includes(query));
  if (partialTitleMatches.length === 1 && partialTitleMatches[0]) {
    return partialTitleMatches[0].id;
  }

  // If we have multiple prefix matches and no unique title match, return first prefix match
  const firstPrefixMatch = prefixMatches[0];
  if (firstPrefixMatch) {
    return firstPrefixMatch.id;
  }

  return null;
}
