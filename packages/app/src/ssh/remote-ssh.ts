import type { SshConnectionLink } from "@getpaseo/protocol/ssh-transport";
import { SshTunnelUnavailableError, type SshHostKeyInspection } from "./tunnel";
import type {
  DeviceSshKeySummary,
  RemoteSshTarget,
  SshConnectionLinkReview,
  SshTunnelClientTransport,
} from "./remote-ssh-types";

// The browser cannot open TCP sockets, and Electron runs OpenSSH in its main process instead.

export function isSshTunnelAvailable(): boolean {
  return false;
}

export function createSshTunnelClientTransport(
  _target: RemoteSshTarget,
): SshTunnelClientTransport | null {
  return null;
}

export function getDeviceSshKey(): Promise<DeviceSshKeySummary> {
  return Promise.reject(new SshTunnelUnavailableError());
}

export function inspectSshHostKey(_target: RemoteSshTarget): Promise<SshHostKeyInspection> {
  return Promise.reject(new SshTunnelUnavailableError());
}

export function trustSshHostKey(
  _target: RemoteSshTarget,
  _inspection: SshHostKeyInspection,
): Promise<void> {
  return Promise.reject(new SshTunnelUnavailableError());
}

export function reviewSshConnectionLink(
  _link: SshConnectionLink,
): Promise<SshConnectionLinkReview> {
  return Promise.reject(new SshTunnelUnavailableError());
}

export function acceptSshConnectionLink(_link: SshConnectionLink): Promise<void> {
  return Promise.reject(new SshTunnelUnavailableError());
}
