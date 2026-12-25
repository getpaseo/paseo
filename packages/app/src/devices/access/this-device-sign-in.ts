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

/** What happens to the device that asks for a change when the host saves a sign-in for it. */
export type ThisDeviceSignIn =
  | { status: "signs_in"; accountName: string }
  /**
   * The same, except that the list of connections, which says how this device came in, has yet to
   * arrive. A sign-in plugin may have let it in, and then nothing happens to it.
   */
  | { status: "probably_signs_in"; accountName: string }
  /** It has a sign-in already or needs none, or the app cannot find out. */
  | { status: "unchanged" };

/**
 * Worked out from what is known before the change, so a change that fails has nothing to take back.
 */
export function describeThisDeviceSignIn(device: ThisDevice): ThisDeviceSignIn {
  const { isLocalCredential, currentCredentialId, accountLabel, clients } = device;
  if (isLocalCredential || currentCredentialId !== null || accountLabel === null) {
    return { status: "unchanged" };
  }
  if (clients.status === "loading")
    return { status: "probably_signs_in", accountName: accountLabel };
  if (clients.status !== "ready") return { status: "unchanged" };
  const current = clients.sessions.find((session) => session.isCurrentSession);
  return current && restsOnPasswordOrNothing(current)
    ? { status: "signs_in", accountName: accountLabel }
    : { status: "unchanged" };
}
