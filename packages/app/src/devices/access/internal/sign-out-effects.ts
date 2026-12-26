import type { AccessPolicy } from "@getpaseo/protocol/access";
import type { DaemonSessionTransport } from "@getpaseo/protocol/daemon-clients";
import {
  describeSignIn,
  signInRulesOf,
  type SignInStatus,
} from "@getpaseo/protocol/sign-in-status";
import type { DeviceView } from "./model";

type SignedOutDevice = Pick<
  DeviceView,
  "credentialId" | "label" | "lastUsedAt" | "presence" | "routes"
>;

/** What the app knows about a host that decides what a signed-out device can do on it. */
export interface SignOutHost {
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">;
  passwordConfigured: boolean;
  independentHostPassword: boolean;
}

/** A device that needs an invite to come back. */
export interface LockedOutDevice extends Omit<SignedOutDevice, "routes"> {
  /** How it is connected, or was until a moment ago. Null when the host holds no connection. */
  transport: DaemonSessionTransport | null;
}

/** What signing devices out does on this host, as the sheet says it before it is done. */
export type SignOutEffects =
  | {
      kind: "may_return";
      /** What the devices need to connect again. */
      signInAfter: SignInStatus;
      /** Empty unless every route needs an invite: the host cannot tell which routes a device has. */
      lockedOut: LockedOutDevice[];
    }
  | { kind: "refused"; passwordStillAdmits: boolean };

/** The effects of removing the saved sign-ins of these devices: one, or all of a person's. */
export function describeSignOut(
  devices: readonly SignedOutDevice[],
  host: SignOutHost,
): SignOutEffects {
  const { policy, passwordConfigured } = host;
  // COMPAT(independentHostPassword): added in v0.23.0, remove gate after 2027-06-25. An older host
  // refuses a device it signed out on every route, unless the device brings the host password.
  if (!host.independentHostPassword) {
    return { kind: "refused", passwordStillAdmits: passwordConfigured };
  }
  const signInAfter = describeSignIn(signInRulesOf(policy, passwordConfigured));
  if (signInAfter !== "invite_required") {
    return { kind: "may_return", signInAfter, lockedOut: [] };
  }
  const lockedOut = devices.flatMap<LockedOutDevice>((device) => {
    const { credentialId, label, lastUsedAt, presence, routes } = device;
    // The host always lets in what runs on its own machine.
    if (routes.includes("local_ipc")) return [];
    return [{ credentialId, label, lastUsedAt, presence, transport: routes[0] ?? null }];
  });
  return { kind: "may_return", signInAfter, lockedOut };
}
