import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";

/**
 * Whether this device saves the password of this host. A host with accounts keeps the device signed
 * in by its key, so it saves none; an older one needs the password to connect again.
 */
export function keepsSavedPassword(serverInfo: ServerInfoStatusPayload | null): boolean {
  return serverInfo?.features?.daemonAccounts !== true;
}
