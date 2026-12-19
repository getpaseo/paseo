import { z } from "zod";
import type { ResolvedProviderInstance } from "@getpaseo/plugin/server/provider";
import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";

/**
 * What a plugin worker process may import. It holds no storage or filesystem code, so the worker
 * never loads the daemon's instance state.
 */
export { missingRequiredSecrets, visibleSecrets } from "./internal/fields.js";

/** The instance hooks that run in a plugin's worker process, by the name they travel under. */
export const WORKER_INSTANCE_OPERATIONS = [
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
  env: z.record(z.string(), z.string()).optional(),
  unsetEnv: z.array(z.string()).optional(),
  args: z.array(z.string()).optional(),
  credentialBindingKey: z.string().optional(),
} satisfies {
  [K in keyof Required<ResolvedProviderInstance>]: z.ZodType<ResolvedProviderInstance[K]>;
};

export const ResolvedInstanceSchema = z.object(resolvedInstanceShape);
