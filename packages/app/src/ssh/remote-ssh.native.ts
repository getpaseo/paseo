import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { requireOptionalNativeModule } from "expo-modules-core";
import { DEFAULT_SSH_DAEMON_PORT, type SshConnectionLink } from "@getpaseo/protocol/ssh-transport";
import { buildDaemonWebSocketUrl } from "@/utils/daemon-endpoints";
import { fromBase64 } from "./base64";
import { loadDeviceSshKey, type SecretStore } from "./device-key";
import type { SshKeyPair } from "./ed25519-key";
import {
  checkHostKey,
  knownHostName,
  trustedHostKeyFromPublicKey,
  trustHostKey,
  type KnownHostsStore,
} from "./known-hosts";
import { loadPairingKey, storePairingKey } from "./pairing-key";
import { createTcpConnector, type TcpConnector, type TcpSocketModule } from "./tcp-socket";
import {
  inspectHostKey,
  openSshTunnel,
  parseSshDestination,
  SshIdentityFileUnsupportedError,
  SshTunnelUnavailableError,
  type SshDestination,
  type SshHostKeyInspection,
  type SshTunnelDependencies,
} from "./tunnel";
import { installSubtleCrypto } from "./web-crypto";
import { createStreamWebSocketTransport } from "./websocket";
import type {
  DeviceSshKeySummary,
  RemoteSshTarget,
  SshConnectionLinkReview,
  SshTunnelClientTransport,
} from "./remote-ssh-types";

/*
 * Remote SSH in the mobile app: the app is the SSH client, over a TCP socket from the
 * PaseoTcpSocket native module (Kotlin on Android, Network.framework on iOS). A build without
 * that module reports Remote SSH as unavailable and the app does not offer it.
 */

const tcpSocketModule = requireOptionalNativeModule<TcpSocketModule>("PaseoTcpSocket");
const connectTcp: TcpConnector | null = tcpSocketModule
  ? createTcpConnector(tcpSocketModule)
  : null;

// After the first unlock, so a reconnect in the background still finds the key; never in backups.
const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const secretStore: SecretStore = {
  get: (name) => SecureStore.getItemAsync(name, SECURE_STORE_OPTIONS),
  set: (name, value) => SecureStore.setItemAsync(name, value, SECURE_STORE_OPTIONS),
};

const KNOWN_HOSTS_STORAGE_KEY = "@paseo:ssh-known-hosts";

const knownHosts: KnownHostsStore = {
  read: () => AsyncStorage.getItem(KNOWN_HOSTS_STORAGE_KEY),
  write: (value) => AsyncStorage.setItem(KNOWN_HOSTS_STORAGE_KEY, value),
};

let deviceKey: Promise<SshKeyPair> | null = null;

/** One load for every caller, so the first connections cannot each make a different key. */
function loadDeviceKey(): Promise<SshKeyPair> {
  deviceKey ??= loadDeviceSshKey(secretStore).catch((error: unknown) => {
    deviceKey = null;
    throw error;
  });
  return deviceKey;
}

async function loadUndershell() {
  installSubtleCrypto(globalThis);
  return import("@workeryard/undershell");
}

function tunnelDependencies(): SshTunnelDependencies {
  if (!connectTcp) throw new SshTunnelUnavailableError();
  return {
    loadUndershell,
    connectSocket: connectTcp,
    loadDeviceKey,
    loadPairingKey: (slot) => loadPairingKey(secretStore, slot),
    knownHosts,
  };
}

export function isSshTunnelAvailable(): boolean {
  return connectTcp !== null;
}

export function createSshTunnelClientTransport(
  target: RemoteSshTarget,
): SshTunnelClientTransport | null {
  if (!connectTcp) return null;
  if (target.identityFile !== undefined) throw new SshIdentityFileUnsupportedError();
  const destination = parseSshDestination(target.host, target.sshPort);
  const daemonPort = target.daemonPort ?? DEFAULT_SSH_DAEMON_PORT;
  const deps = tunnelDependencies();
  return {
    url: buildDaemonWebSocketUrl(`127.0.0.1:${daemonPort}`, { useTls: false }),
    transportFactory: (request) =>
      createStreamWebSocketTransport(async () => {
        const tunnel = await openSshTunnel(destination, daemonPort, deps);
        return { stream: tunnel.channel, close: tunnel.close };
      }, request),
  };
}

export async function getDeviceSshKey(): Promise<DeviceSshKeySummary> {
  const key = await loadDeviceKey();
  return { authorizedKey: key.authorizedKey, fingerprint: key.fingerprint };
}

export async function inspectSshHostKey(target: RemoteSshTarget): Promise<SshHostKeyInspection> {
  if (target.identityFile !== undefined) throw new SshIdentityFileUnsupportedError();
  return inspectHostKey(parseSshDestination(target.host, target.sshPort), tunnelDependencies());
}

export function trustSshHostKey(
  target: RemoteSshTarget,
  inspection: SshHostKeyInspection,
): Promise<void> {
  const destination = parseSshDestination(target.host, target.sshPort);
  return trustHostKey(
    knownHosts,
    knownHostName(destination.hostname, destination.port),
    inspection.hostKey,
  );
}

function formatDestination(destination: SshDestination): string {
  const account = `${destination.username}@${destination.hostname}`;
  if (destination.port === 22) return account;
  const hostname = destination.hostname.includes(":")
    ? `[${destination.hostname}]`
    : destination.hostname;
  return `${destination.username}@${hostname}:${destination.port}`;
}

export async function reviewSshConnectionLink(
  link: SshConnectionLink,
): Promise<SshConnectionLinkReview> {
  if (!connectTcp) throw new SshTunnelUnavailableError();
  const destination = parseSshDestination(link.target.host, link.target.sshPort);
  const hostKey = trustedHostKeyFromPublicKey(link.hostKey);
  const name = knownHostName(destination.hostname, destination.port);
  const status = await checkHostKey(knownHosts, name, hostKey);
  return {
    destination: formatDestination(destination),
    hostKey,
    hostKeyStatus: status.kind,
    includesLoginKey: link.privateKey !== undefined,
  };
}

/** Trusts the link's host key and keeps its login key, before the host is first reached. */
export async function acceptSshConnectionLink(link: SshConnectionLink): Promise<void> {
  const destination = parseSshDestination(link.target.host, link.target.sshPort);
  await trustHostKey(
    knownHosts,
    knownHostName(destination.hostname, destination.port),
    trustedHostKeyFromPublicKey(link.hostKey),
  );
  if (link.privateKey) {
    await storePairingKey(
      secretStore,
      { destination, daemonPort: link.target.daemonPort },
      fromBase64(link.privateKey.seed),
    );
  }
}
