/**
 * What `daemon-process.ts` takes and reports. Kept apart from it so a test in another package can
 * import the types without compiling the daemon.
 */
import { AgentTimelineItemPayloadSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";

/** Passed to the process as its one JSON argument. */
export const daemonProcessOptionsSchema = z.strictObject({
  relayEnabled: z.boolean().optional(),
  relayEndpoint: z.string().optional(),
  relayUseTls: z.boolean().optional(),
});
export type DaemonProcessOptions = z.infer<typeof daemonProcessOptionsSchema>;

/** Sent over IPC once the daemon is listening. */
export const daemonProcessReadySchema = z.strictObject({
  port: z.number().int().positive(),
  serverId: z.string().min(1),
  daemonPublicKeyB64: z.string().min(1),
});
export type DaemonProcessReady = z.infer<typeof daemonProcessReadySchema>;

/** Sent over IPC to store rows in an agent's history, in order, as its provider would. */
export const daemonProcessAppendSchema = z.strictObject({
  agentId: z.string().min(1),
  items: z.array(AgentTimelineItemPayloadSchema),
});
export type DaemonProcessAppend = z.infer<typeof daemonProcessAppendSchema>;

/** Answers an append once every row is stored, or with why one was not. */
export const daemonProcessAppendedSchema = z.strictObject({ error: z.string().nullable() });
export type DaemonProcessAppended = z.infer<typeof daemonProcessAppendedSchema>;
