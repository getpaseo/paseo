import type { AccessPolicy } from "@getpaseo/protocol/access";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { LiveClients } from "@/devices/live-clients";

/** Who keeps their connection and who is cut off when the host starts asking for a sign-in. */
export interface AccessImpact {
  /** Until `ready`, nobody is promised to stay connected. */
  clientsStatus: "loading" | "ready" | "error";
  staysConnected: DaemonSessionSummary[];
  disconnects: DaemonSessionSummary[];
}

/**
 * Mirrors what the host does when access control turns on or a password is set: it closes every
 * session admitted without credentials, except the one that asked. Sessions admitted by a password,
 * a device key, a local credential or the hub keep their connection. Every live session counts,
 * host links included.
 */
export function buildAccessImpact(clients: LiveClients): AccessImpact {
  const impact: AccessImpact = {
    clientsStatus:
      clients.status === "ready" || clients.status === "loading" ? clients.status : "error",
    staysConnected: [],
    disconnects: [],
  };
  if (clients.status !== "ready") return impact;
  for (const session of clients.sessions) {
    const cutOff = session.authMethod === "unprotected" && !session.isCurrentSession;
    (cutOff ? impact.disconnects : impact.staysConnected).push(session);
  }
  return impact;
}

/** Turning access control on closes a relay that still lets anyone in, and it stays closed. */
export function enablingClosesRelay(policy: Pick<AccessPolicy, "relayRequiresAuth">): boolean {
  return !policy.relayRequiresAuth;
}
