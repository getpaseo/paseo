import { z } from "zod";
import type {
  AgentProcessHost,
  InterruptedAgentProcess,
} from "../../../agent-process/agent-process-host.js";
import { OwnedServerSchema } from "./owned-server.js";

/** The turn a session is on, as a later daemon needs it to continue. */
export const TurnRecordSchema = z.object({
  id: z.string().min(1),
  baselineIdleTime: z.number().optional(),
  outputSchema: z.unknown().optional(),
});
export type TurnRecord = z.infer<typeof TurnRecordSchema>;

/** Which part of the session's messages the daemon has. */
export const PublishedMessagesSchema = z.object({
  /** Messages up to this one are published. Null when the session began with nothing published. */
  through: z.string().nullable(),
  /** Later messages that are published whole. */
  whole: z.array(z.string()),
  /** Of later messages still being written: text lengths, tool states and compaction states. */
  parts: z.record(z.string(), z.union([z.number(), z.string()])),
});
export type PublishedMessages = z.infer<typeof PublishedMessagesSchema>;

const NotesSchema = z.object({
  /** Null when Paseo did not start the server; it is then found as for any session. */
  server: OwnedServerSchema.nullable(),
  turn: TurnRecordSchema.optional(),
  published: PublishedMessagesSchema,
});

export interface OpenCodeTakeover {
  server: z.infer<typeof OwnedServerSchema> | null;
  /** Null when the session was between turns. */
  turn: TurnRecord | null;
  published: PublishedMessages;
}

/**
 * What an earlier daemon was doing with a session that OpenCode kept working on. Null when there
 * is nothing to take over; throws when its notes do not describe the turn it was on.
 */
export function readOpenCodeTakeover(host: AgentProcessHost | undefined): OpenCodeTakeover | null {
  const interrupted: InterruptedAgentProcess | null = host?.interrupted ?? null;
  if (!interrupted) return null;
  const { server, turn, published } = NotesSchema.parse(interrupted.notes);
  if (interrupted.turnId === null) return { server, turn: null, published };
  if (turn?.id !== interrupted.turnId) throw new Error("The interrupted turn was not recorded");
  return { server, turn, published };
}
