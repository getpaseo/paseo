import { z } from "zod";
import type { ResolvedProviderInstance } from "@getpaseo/plugin/server/provider";
import { JsonWireValueSchema, type ProviderConfigField } from "@getpaseo/protocol/provider-config";

/**
 * What a plugin worker process may import. It holds no storage or filesystem code, so the worker
 * never loads the daemon's instance state.
 */
export { buildInstanceContext, missingRequiredSecrets } from "./internal/fields.js";

/**
 * What the daemon asks of a plugin's worker, by the name it travels under. `context` is not a
 * hook: the worker applies its settings schema and secret visibility, which only it holds.
 */
export const WORKER_INSTANCE_OPERATIONS = [
  "context",
  "resolve",
  "prepare",
  "cleanup",
  "sign_in_command",
] as const;
export type WorkerInstanceOperation = (typeof WORKER_INSTANCE_OPERATIONS)[number];

/** What a worker tells the daemon about its instance hooks when it registers a provider. */
export interface WorkerInstanceMetadata {
  /** The settings form. Functions and the settings schema stay in the worker. */
  fields?: ProviderConfigField[];
  operations: WorkerInstanceOperation[];
}

/**
 * What a worker's resolve hook returns, and what travels back to it for cleanup and sign-in. The
 * shape is checked against the SDK's `ResolvedProviderInstance` in both directions, so a property
 * added there fails to compile here instead of being stripped on the worker path.
 */
const resolvedInstanceShape = {
  env: z.record(z.string(), z.string()).readonly().optional(),
  unsetEnv: z.array(z.string()).readonly().optional(),
  args: z.array(z.string()).readonly().optional(),
} satisfies {
  [K in keyof Required<ResolvedProviderInstance>]: z.ZodType<ResolvedProviderInstance[K]>;
};

export const ResolvedInstanceSchema = z.object(resolvedInstanceShape);

/**
 * The worker's answer to `context`: the settings it accepts, or why it rejects them. The worker
 * builds it and the daemon parses it with this one schema.
 */
export const WorkerContextResultSchema = z.union([
  z.object({ invalid: z.string() }),
  z.object({
    settings: z.record(z.string(), JsonWireValueSchema),
    secrets: z.record(z.string(), z.string()),
  }),
]);
export type WorkerContextResult = z.infer<typeof WorkerContextResultSchema>;

/** The saved settings and stored secrets the worker turns into what its hooks see. */
export const WorkerContextInputSchema = z
  .object({
    settings: z.record(z.string(), JsonWireValueSchema),
    stored: z.record(z.string(), z.string()),
  })
  .strict();

/** What the hooks receive; the daemon built it from the worker's own `context` answer. */
export const WorkerInstanceContextSchema = z
  .object({
    id: z.string().min(1),
    baseProvider: z.string().min(1),
    directories: z
      .record(
        z.string(),
        z.object({ mode: z.enum(["managed", "custom"]), path: z.string().min(1) }).optional(),
      )
      .readonly(),
    settings: z.record(z.string(), JsonWireValueSchema),
    secrets: z.record(z.string(), z.string().optional()).readonly(),
    env: z.record(z.string(), z.string()).readonly(),
  })
  .strict();

/**
 * One request to a plugin's worker; each operation carries what the worker needs to answer it.
 * The worker parses what arrives with this schema, so a hook never sees a missing payload.
 */
export const WorkerInstanceRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("context"), input: WorkerContextInputSchema }),
  z.object({
    operation: z.enum(["resolve", "prepare"]),
    context: WorkerInstanceContextSchema,
  }),
  z.object({
    operation: z.literal("cleanup"),
    context: WorkerInstanceContextSchema.extend({ managedDirPath: z.string().min(1).optional() }),
    resolved: ResolvedInstanceSchema,
  }),
  z.object({
    operation: z.literal("sign_in_command"),
    context: WorkerInstanceContextSchema,
    resolved: ResolvedInstanceSchema,
  }),
]);

export type WorkerInstanceRequest = z.infer<typeof WorkerInstanceRequestSchema>;

/** Sends a request to a plugin's worker and returns the hook's result. */
export type WorkerInstanceCall = (request: WorkerInstanceRequest) => Promise<unknown>;
