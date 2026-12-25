import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";

/** The host's live sessions, or why they cannot be listed. Reading them needs `access.manage`. */
export type LiveClients =
  | { status: "ready"; sessions: readonly DaemonSessionSummary[] }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "unavailable"; reason: "unsupported" | "forbidden" };

/**
 * Another session that got in without bringing anything. The host ends it as soon as connecting
 * needs a sign-in: a host password is set, or access control turns on.
 */
export function connectedWithoutSignIn(session: DaemonSessionSummary): boolean {
  return session.authMethod === "unprotected" && !session.isCurrentSession;
}

/** Host links are other daemons connected to this one. Every other session is a client. */
export function partitionSessions(sessions: readonly DaemonSessionSummary[]): {
  hostLinks: DaemonSessionSummary[];
  clients: DaemonSessionSummary[];
} {
  const hostLinks: DaemonSessionSummary[] = [];
  const clients: DaemonSessionSummary[] = [];
  for (const session of sessions) {
    (session.servesHostLink === true ? hostLinks : clients).push(session);
  }
  return { hostLinks, clients };
}
