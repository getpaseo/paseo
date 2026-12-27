import type { LiveClients } from "@/devices/live-clients";
import { restsOnPasswordOrNothing } from "./access-impact";

export interface ThisDevice {
  /** On the host machine, so the host never asks it for a sign-in. */
  isLocalCredential: boolean;
  /** Its saved sign-in. `null` is none, `undefined` a host that does not say. */
  currentCredentialId: string | null | undefined;
  accountLabel: string | null;
  clients: LiveClients;
}

/**
 * The account this device signs in to when the host saves a sign-in for the device that asked for a
 * change, or `null` when it has one already or needs none. Worked out from what is known before the
 * change, so a change that fails has nothing to take back.
 */
export function signsInAs(device: ThisDevice): string | null {
  const { isLocalCredential, currentCredentialId, accountLabel, clients } = device;
  if (isLocalCredential || currentCredentialId !== null) return null;
  if (clients.status !== "ready") return null;
  const current = clients.sessions.find((session) => session.isCurrentSession);
  return current && restsOnPasswordOrNothing(current) ? accountLabel : null;
}
