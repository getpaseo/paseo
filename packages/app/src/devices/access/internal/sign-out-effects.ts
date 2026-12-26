import type { AccessPolicy } from "@getpaseo/protocol/access";
import type { DaemonSessionTransport } from "@getpaseo/protocol/daemon-clients";
import {
  describeSignIn,
  findOpenRoutes,
  signInRulesOf,
  type SignInStatus,
} from "@getpaseo/protocol/sign-in-status";
import { sessionsSignedInAs, type LiveClients } from "@/devices/live-clients";
import type { DeviceView } from "./model";

type SignedOutDevice = Pick<DeviceView, "credentialId" | "label" | "lastUsedAt" | "presence">;

/** What the app knows about a host that decides what a signed-out device can do on it. */
export interface SignOutHost {
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">;
  passwordConfigured: boolean;
  independentHostPassword: boolean;
  connections: LiveClients;
}

/** A device that needs an invite to come back. */
export interface LockedOutDevice extends SignedOutDevice {
  /** How it is connected, or was until a moment ago. Null when the host holds no connection. */
  transport: DaemonSessionTransport | null;
}

/** What signing devices out does on this host, as the sheet says it before it is done. */
export type SignOutEffects =
  | {
      kind: "may_return";
      /** What the devices need to connect again. */
      signInAfter: SignInStatus;
      /** Nobody is named until `ready`. */
      connectionsStatus: "loading" | "ready" | "error";
      lockedOut: LockedOutDevice[];
    }
  | { kind: "refused"; passwordStillAdmits: boolean };

/** The effects of removing the saved sign-ins of these devices: one, or all of a person's. */
export function describeSignOut(
  devices: readonly SignedOutDevice[],
  host: SignOutHost,
): SignOutEffects {
  const { policy, passwordConfigured, connections } = host;
  // COMPAT(independentHostPassword): added in v0.23.0, remove gate after 2027-06-25. An older host
  // refuses a device it signed out on every route, unless the device brings the host password.
  if (!host.independentHostPassword) {
    return { kind: "refused", passwordStillAdmits: passwordConfigured };
  }
  const rules = signInRulesOf(policy, passwordConfigured);
  const open = findOpenRoutes(rules);
  const signInAfter = describeSignIn(rules);
  // The password brings a device back on every route, and an open relay means every route is open.
  if (passwordConfigured || open.relay) {
    return { kind: "may_return", signInAfter, connectionsStatus: "ready", lockedOut: [] };
  }
  // With every route closed the connections only say how a device is connected, not who is listed.
  if (open.direct && (connections.status === "loading" || connections.status === "error")) {
    return {
      kind: "may_return",
      signInAfter,
      connectionsStatus: connections.status,
      lockedOut: [],
    };
  }
  const lockedOut = devices.flatMap<LockedOutDevice>((device) => {
    const routes = routesOf(device.credentialId, connections);
    const isLockedOut =
      routes.length > 0 ? !routes.some((route) => letsIn(route, open)) : !open.direct;
    if (!isLockedOut) return [];
    const { credentialId, label, lastUsedAt, presence } = device;
    return [{ credentialId, label, lastUsedAt, presence, transport: routes[0] ?? null }];
  });
  return { kind: "may_return", signInAfter, connectionsStatus: "ready", lockedOut };
}

/** The routes a device is on, or was on when it dropped a moment ago. */
function routesOf(credentialId: string, connections: LiveClients): DaemonSessionTransport[] {
  if (connections.status !== "ready") return [];
  const sessions = sessionsSignedInAs(connections.sessions, credentialId);
  const connected = sessions.filter((session) => session.socketCount > 0);
  return (connected.length > 0 ? connected : sessions).map((session) => session.transport);
}

/** Whether a device that brings nothing gets in this way. The host machine itself always does. */
function letsIn(transport: DaemonSessionTransport, open: { direct: boolean; relay: boolean }) {
  if (transport === "local_ipc") return true;
  return transport === "relay" ? open.relay : open.direct;
}
