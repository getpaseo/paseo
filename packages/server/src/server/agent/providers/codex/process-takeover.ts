import { z } from "zod";
import type { AgentProcessHost } from "../../agent-process/agent-process-host.js";
import { REQUEST_IDS_PER_DAEMON } from "../../agent-process/json-rpc-process.js";

const CodexThreadSettingsSchema = z.object({
  sandbox: z.unknown(),
  collaborationMode: z.unknown(),
});
/** The parts of Codex's reply to opening the thread that later turns depend on. */
export type CodexThreadSettings = z.infer<typeof CodexThreadSettingsSchema>;

const CodexProcessNotesSchema = z.object({
  requestIdBase: z.number().int().nonnegative(),
  /** Codex's reply to `initialize`, which it accepts once per process. */
  initialized: z.unknown(),
  thread: CodexThreadSettingsSchema.nullable().default(null),
});

/** Codex as an earlier daemon left it, and how this daemon goes on with it. */
export interface CodexTakeover {
  requestIdBase: number;
  initialized: unknown;
  thread: CodexThreadSettings | null;
  /** The turn the process is working on, by the id the timeline has for it. */
  turnId: string | null;
  turnFrom: number;
  /** The replay is past `turnFrom`. */
  turnReached: boolean;
  /** Settles once this session's state is rebuilt. Codex's requests wait for it. */
  replayed: Promise<void>;
  finish: () => void;
}

export function readCodexTakeover(host: AgentProcessHost | undefined): CodexTakeover | null {
  const interrupted = host?.interrupted;
  if (!interrupted) return null;
  const notes = CodexProcessNotesSchema.parse(interrupted.notes);
  let finish!: () => void;
  const replayed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    ...notes,
    requestIdBase: notes.requestIdBase + REQUEST_IDS_PER_DAEMON,
    turnId: interrupted.turnId,
    turnFrom: interrupted.turnFrom,
    turnReached: false,
    replayed,
    finish,
  };
}
