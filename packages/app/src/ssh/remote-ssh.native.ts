import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { requireOptionalNativeModule } from "expo-modules-core";
import { DEFAULT_SSH_DAEMON_PORT } from "@getpaseo/protocol/ssh-transport";
import { buildDaemonWebSocketUrl } from "@/utils/daemon-endpoints";
import { loadDeviceSshKey, type DeviceSshKey, type SecretStore } from "./device-key";
import { knownHostName, trustHostKey, type KnownHostsStore } from "./known-hosts";
import { createTcpConnector, type TcpConnector, type TcpSocketModule } from "./tcp-socket";
import {
  inspectHostKey,
  openSshTunnel,
  parseSshDestination,
  SshTunnelUnavailableError,
  type SshHostKeyInspection,
  type SshTunnelDependencies,
} from "./tunnel";
import { installSubtleCrypto } from "./web-crypto";
import { createStreamWebSocketTransport } from "./websocket";
import type {
  DeviceSshKeySummary,
  RemoteSshTarget,
  SshTunnelClientTransport,
} from "./remote-ssh-types";

/*
 * Remote SSH in the mobile app: the app is the SSH client, over a TCP socket from the
 * PaseoTcpSocket native module. A platform without that module (iOS, until it has one) reports
 * Remote SSH as unavailable and the app does not offer it.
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

let deviceKey: Promise<DeviceSshKey> | null = null;

/** One load for every caller, so the first connections cannot each make a different key. */
function loadDeviceKey(): Promise<DeviceSshKey> {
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
  return { loadUndershell, connectSocket: connectTcp, loadDeviceKey, knownHosts };
}

export function isSshTunnelAvailable(): boolean {
  return connectTcp !== null;
}

export function createSshTunnelClientTransport(
  target: RemoteSshTarget,
): SshTunnelClientTransport | null {
  if (!connectTcp) return null;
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

export function inspectSshHostKey(target: RemoteSshTarget): Promise<SshHostKeyInspection> {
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
