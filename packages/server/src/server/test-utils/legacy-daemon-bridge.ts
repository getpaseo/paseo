import { startDaemonBridge, type DaemonBridge } from "./daemon-bridge.js";

/**
 * A daemon from before accounts, in front of a current one: it never hears a device key, and never
 * announces accounts. The password is still checked by the real daemon behind it.
 */
export function startLegacyDaemonBridge(daemonPort: number): Promise<DaemonBridge> {
  return startDaemonBridge(daemonPort, () => ({
    toDaemon: withoutDeviceKey,
    fromDaemon: (frame, isBinary, send) =>
      send(isBinary ? frame : withoutAccounts(frame.toString())),
  }));
}

function withoutDeviceKey(frame: string): string {
  const message = JSON.parse(frame);
  if (message.type !== "hello") return frame;
  delete message.device;
  return JSON.stringify(message);
}

function withoutAccounts(frame: string): string {
  const message = JSON.parse(frame);
  const payload = message.message?.payload;
  if (payload?.status !== "server_info") return frame;
  delete payload.features?.daemonAccounts;
  delete payload.currentAccount;
  delete payload.currentCredentialId;
  return JSON.stringify(message);
}
