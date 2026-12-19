import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";

/** The host's live sessions, or why they cannot be listed. Reading them needs `access.manage`. */
export type LiveClients =
  | { status: "ready"; sessions: readonly DaemonSessionSummary[] }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "unavailable"; reason: "unsupported" | "forbidden" };
