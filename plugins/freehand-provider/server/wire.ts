import { z } from "zod";

export const startInfoSchema = z
  .object({
    url: z.string().url(),
    version: z.string().optional(),
  })
  .strip();

export const pingSchema = z
  .object({
    build: z.string().optional(),
    version: z.string().optional(),
    busy: z.boolean().optional(),
    pid: z.number().optional(),
  })
  .strip();

const modelEntrySchema = z.union([
  z.string().min(1),
  z
    .object({
      id: z.string().min(1),
      label: z.string().optional(),
      name: z.string().optional(),
      context_window: z.number().int().positive().nullable().optional(),
      efforts: z.array(z.string()).optional(),
    })
    .strip(),
]);

export const modelsResponseSchema = z
  .object({
    models: z.array(modelEntrySchema).default([]),
    current: z.string().nullable().optional(),
    efforts: z.record(z.string(), z.array(z.string())).default({}),
  })
  .strip();

export const sessionSummarySchema = z
  .object({
    id: z.string().min(1),
    cwd: z.string().nullable().optional(),
    project: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    asked: z.union([z.number(), z.string()]).nullable().optional(),
    updated: z.union([z.number(), z.string()]).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .strip();

export const stateResponseSchema = z
  .object({
    version: z.string().optional(),
    cwd: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    reasoning_effort: z.string().nullable().optional(),
    service: z.string().nullable().optional(),
    sessions: z.array(sessionSummarySchema).default([]),
  })
  .strip();

export const commandEntrySchema = z
  .object({
    name: z.string().min(1),
    description: z.string().default(""),
    kind: z.string().default("builtin"),
  })
  .strip();

export const commandsResponseSchema = z
  .object({
    commands: z.array(commandEntrySchema).default([]),
  })
  .strip();

export const sessionStateSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().default(""),
    cwd: z.string().nullable().optional(),
    busy: z.boolean().default(false),
    stopping: z.boolean().default(false),
    archived: z.boolean().default(false),
    model: z.string().nullable().optional(),
    reasoning_effort: z.string().nullable().optional(),
    efforts: z.array(z.string()).default([]),
    provider: z.string().nullable().optional(),
    account: z.string().nullable().optional(),
    service: z.string().nullable().optional(),
    context_tokens: z.number().nonnegative().nullable().optional(),
    context_window: z.number().positive().nullable().optional(),
    context_share: z.number().nullable().optional(),
    cost: z.string().nullable().optional(),
    steer: z.boolean().default(true),
  })
  .strip();

export const historyEntrySchema = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    summary: z.string().optional(),
    note: z.string().optional(),
    name: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    output: z.string().optional(),
    done: z.boolean().optional(),
    ok: z.boolean().optional(),
    status: z.string().optional(),
    n: z.number().int().optional(),
    queued: z.boolean().optional(),
    at: z.union([z.number(), z.string()]).nullable().optional(),
  })
  .passthrough();

export const sessionSnapshotSchema = z
  .object({
    state: sessionStateSchema,
    history: z.array(historyEntrySchema).default([]),
  })
  .strip();

export const createSessionResponseSchema = z
  .object({
    id: z.string().min(1),
  })
  .strip();

export const configResponseSchema = z
  .object({
    state: sessionStateSchema,
  })
  .strip();

export const messageResponseSchema = z
  .object({
    result: z.string().optional(),
  })
  .passthrough();

export const okResponseSchema = z
  .object({
    ok: z.boolean().optional(),
  })
  .passthrough();

export const rewindResponseSchema = z
  .object({
    state: sessionStateSchema,
    history: z.array(historyEntrySchema).default([]),
  })
  .passthrough();

export const sseEventSchema = z
  .object({
    type: z.string(),
    seq: z.number().int().optional(),
    delta: z.string().optional(),
    text: z.string().optional(),
    summary: z.string().optional(),
    note: z.string().optional(),
    name: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    output: z.string().optional(),
    ok: z.boolean().optional(),
    status: z.string().optional(),
    title: z.string().optional(),
    n: z.number().int().optional(),
    problem: z.string().optional(),
    state: sessionStateSchema.optional(),
  })
  .passthrough();

export const persistenceSchema = z
  .object({
    sessionId: z.string().min(1),
    model: z.string().optional(),
    thinkingOption: z.string().optional(),
  })
  .strip();

export const revertTokenSchema = z
  .object({
    n: z.number().int().positive(),
  })
  .strip();

export type FreehandSessionState = z.infer<typeof sessionStateSchema>;
export type FreehandHistoryEntry = z.infer<typeof historyEntrySchema>;
export type FreehandSseEvent = z.infer<typeof sseEventSchema>;
export type FreehandModelsResponse = z.infer<typeof modelsResponseSchema>;
export type FreehandStateResponse = z.infer<typeof stateResponseSchema>;
export type FreehandCommandEntry = z.infer<typeof commandEntrySchema>;
