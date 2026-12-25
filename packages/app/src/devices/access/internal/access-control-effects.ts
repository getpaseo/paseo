import type { AccessPolicy } from "@getpaseo/protocol/access";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import {
  describeSignIn,
  findOpenRoutes,
  signInRulesOf,
  type SignInStatus,
} from "@getpaseo/protocol/sign-in-status";
import {
  buildAccessImpact,
  usesHostPassword,
  type AccessImpact,
} from "@/devices/access/access-impact";
import {
  describeThisDeviceSignIn,
  type ThisDeviceSignIn,
} from "@/devices/access/this-device-sign-in";
import { sessionsSignedInAs, type LiveClients } from "@/devices/live-clients";
import type { AccountView } from "./model";

export type AccessControlChange = "turn_on" | "turn_off" | "require_relay_invites";

/** What the app knows about a host that decides what a change to its access control does. */
export interface AccessControlHost {
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">;
  passwordConfigured: boolean;
  /** This device is on the host machine, so the host never asks it for a sign-in. */
  isLocalCredential: boolean;
  currentCredentialId: string | null | undefined;
  accountLabel: string;
  /** The accounts on screen, with the devices signed in to them. */
  accounts: readonly Pick<AccountView, "label" | "devices">[];
  /** Every connection, command line and MCP included. */
  connections: LiveClients;
}

export type AccessControlSentence =
  | "turn_on_signs_in"
  | "turn_on_signs_in_and_closes_relay"
  | "turn_on_stays_signed_in"
  | "turn_on_stays_signed_in_and_closes_relay"
  | "turn_off"
  | "require_relay_invites_signs_in"
  | "require_relay_invites_stays_signed_in";

/** Another device the change leaves signed in, and what keeps it so. */
export type StayingDevice =
  | { kind: "signed_in"; id: string; label: string; accountLabel: string; isOnline: boolean }
  | { kind: "host_password"; session: DaemonSessionSummary };

/** What a change to access control does on this host, as the sheet says it before it is made. */
export interface AccessControlEffects {
  sentence: AccessControlSentence;
  /**
   * True until the app knows what happens to this device. The sentence is then the likeliest one, for
   * the room it takes, and is not to be read out or shown.
   */
  isChecking: boolean;
  /** Who this device signs in as, for the sentences that say it does. */
  accountName: string | null;
  signInAfter: SignInStatus;
  /** Null when the change leaves every connection as it is. */
  connections: (AccessImpact & { staysSignedIn: StayingDevice[] }) | null;
}

export function describeAccessControlChange(
  change: AccessControlChange,
  host: AccessControlHost,
): AccessControlEffects {
  const { policy, passwordConfigured } = host;
  switch (change) {
    case "turn_off":
      return {
        sentence: "turn_off",
        isChecking: false,
        accountName: null,
        signInAfter: describeSignIn(signInRulesOf({ ...policy, mode: "open" }, passwordConfigured)),
        connections: null,
      };
    case "turn_on": {
      const thisDevice = describeThisDeviceSignIn({ ...host, clients: host.connections });
      const accountName = accountNameOf(thisDevice);
      return {
        sentence: turnOnSentence(accountName !== null, isRelayOpen(host)),
        isChecking: thisDevice.status === "probably_signs_in",
        accountName,
        signInAfter: describeSignIn(
          signInRulesOf({ mode: "protected", relayRequiresAuth: true }, passwordConfigured),
        ),
        connections: {
          ...buildAccessImpact(host.connections, "access_control"),
          staysSignedIn: listStayingDevices(host, "any_route"),
        },
      };
    }
    case "require_relay_invites": {
      const thisDevice = describeThisDeviceSignIn({ ...host, clients: host.connections });
      const accountName = accountNameOf(thisDevice);
      return {
        sentence: accountName
          ? "require_relay_invites_signs_in"
          : "require_relay_invites_stays_signed_in",
        isChecking: thisDevice.status === "probably_signs_in",
        accountName,
        signInAfter: describeSignIn(
          signInRulesOf({ ...policy, relayRequiresAuth: true }, passwordConfigured),
        ),
        connections: {
          ...buildAccessImpact(host.connections, "relay_invites"),
          staysSignedIn: listStayingDevices(host, "relay"),
        },
      };
    }
  }
}

/** The relay lets in a device that brings nothing. Once closed, it never does again. */
export function isRelayOpen(host: Pick<AccessControlHost, "policy" | "passwordConfigured">) {
  return findOpenRoutes(signInRulesOf(host.policy, host.passwordConfigured)).relay;
}

function accountNameOf(thisDevice: ThisDeviceSignIn): string | null {
  return thisDevice.status === "unchanged" ? null : thisDevice.accountName;
}

function turnOnSentence(signsIn: boolean, closesRelay: boolean): AccessControlSentence {
  if (closesRelay) {
    return signsIn
      ? "turn_on_signs_in_and_closes_relay"
      : "turn_on_stays_signed_in_and_closes_relay";
  }
  return signsIn ? "turn_on_signs_in" : "turn_on_stays_signed_in";
}

/**
 * The other devices with a sign-in the change leaves working, then those in by the host password. A
 * change to every route also covers devices that are offline. This device is not one of them: the
 * sentence above the list says what happens to it.
 */
function listStayingDevices(
  { accounts, connections, passwordConfigured }: AccessControlHost,
  route: "any_route" | "relay",
): StayingDevice[] {
  if (connections.status !== "ready") return [];
  const { sessions } = connections;
  const isOnRoute = (session: DaemonSessionSummary) =>
    route === "any_route" || session.transport === "relay";
  const isAffected = (credentialId: string) =>
    route === "any_route" || sessionsSignedInAs(sessions, credentialId).some(isOnRoute);
  const signedIn = accounts.flatMap((account) =>
    account.devices
      .filter((device) => !device.isThisDevice && isAffected(device.credentialId))
      .map<StayingDevice>((device) => ({
        kind: "signed_in",
        id: device.credentialId,
        label: device.label,
        accountLabel: account.label,
        isOnline: device.presence === "online",
      })),
  );
  if (!passwordConfigured) return signedIn;
  const byPassword = sessions
    .filter(
      (session) =>
        !session.isCurrentSession &&
        session.credentialId == null &&
        usesHostPassword(session) &&
        isOnRoute(session),
    )
    .map<StayingDevice>((session) => ({ kind: "host_password", session }));
  return [...signedIn, ...byPassword];
}
