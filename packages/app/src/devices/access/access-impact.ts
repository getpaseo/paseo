import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { LiveClients } from "@/devices/live-clients";

/** The changes that make a host ask for a sign-in it did not ask for before. */
export type SignInRequirement = "access_control" | "relay_invites" | "host_password";

/** Who a change cuts off. */
export interface AccessImpact {
  /** Nobody is named until `ready`. */
  clientsStatus: "loading" | "ready" | "error";
  disconnects: DaemonSessionSummary[];
}

/**
 * The connections the host closes when it makes this change, by the host's own rule: those that
 * brought nothing the host accepts from now on, except the one that asked. Expects every connection,
 * command line and MCP included, because the host closes those too.
 */
export function buildAccessImpact(
  connections: LiveClients,
  requirement: SignInRequirement,
): AccessImpact {
  if (connections.status !== "ready") {
    return {
      clientsStatus: connections.status === "loading" ? "loading" : "error",
      disconnects: [],
    };
  }
  return {
    clientsStatus: "ready",
    disconnects: connections.sessions.filter(
      (session) => !session.isCurrentSession && isCutOffBy(requirement, session),
    ),
  };
}

function isCutOffBy(requirement: SignInRequirement, session: DaemonSessionSummary): boolean {
  if (!restsOnPasswordOrNothing(session)) return false;
  switch (requirement) {
    case "host_password":
      return true;
    case "access_control":
      return !usesHostPassword(session);
    case "relay_invites":
      return session.transport === "relay" && !usesHostPassword(session);
  }
}

/**
 * True for a session with no sign-in of its own. One admitted in a way this app does not know is
 * not claimed to be one.
 */
export function restsOnPasswordOrNothing(session: DaemonSessionSummary): boolean {
  return (
    session.credentialId == null &&
    (session.authMethod === "unprotected" || usesHostPassword(session))
  );
}

export function usesHostPassword({ authMethod }: DaemonSessionSummary): boolean {
  return authMethod === "password" || authMethod === "header_bearer";
}
