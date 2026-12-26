import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";

/** The host's live sessions, or why they cannot be listed. Reading them needs `access.manage`. */
export type LiveClients =
  | { status: "ready"; sessions: readonly DaemonSessionSummary[] }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "unavailable"; reason: "unsupported" | "forbidden" };

/** The sessions of one saved sign-in. A device can have several, such as an app and a command line. */
export function sessionsSignedInAs(
  sessions: readonly DaemonSessionSummary[],
  credentialId: string,
): DaemonSessionSummary[] {
  return sessions.filter((session) => session.credentialId === credentialId);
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
