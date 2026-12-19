import { z } from "zod";
import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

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

export type WorkerInstanceCall = (input: {
  operation: WorkerInstanceOperation;
  context: ProviderInstanceContext;
  resolved?: ResolvedProviderInstance;
}) => Promise<unknown>;

const ResolvedInstanceSchema = z
  .object({
    env: z.record(z.string(), z.string()).optional(),
    unsetEnv: z.array(z.string()).optional(),
    args: z.array(z.string()).optional(),
    credentialBindingKey: z.string().optional(),
  })
  .strict();
const SignInCommandSchema = z.array(z.string()).optional();

/**
 * The hooks of a provider whose code runs in a plugin worker, each call crossing the process
 * boundary. The worker validates settings against its own schema, so the daemon accepts any record.
 */
export function createWorkerInstanceHooks(options: {
  metadata: WorkerInstanceMetadata;
  call: WorkerInstanceCall;
}): ProviderInstanceHooks {
  const { metadata, call } = options;
  const has = (operation: WorkerInstanceOperation) => metadata.operations.includes(operation);
  return {
    ...(metadata.fields
      ? {
          instanceSettings: {
            fields: metadata.fields,
            schema: z.record(z.string(), z.unknown()) as unknown as z.ZodType<
              Record<string, JsonValue>
            >,
          },
        }
      : {}),
    ...(has("resolve")
      ? {
          resolveInstance: async (context) =>
            ResolvedInstanceSchema.parse((await call({ operation: "resolve", context })) ?? {}),
        }
      : {}),
    ...(has("prepare")
      ? {
          prepareInstance: async (context) => {
            await call({ operation: "prepare", context });
          },
        }
      : {}),
    ...(has("cleanup")
      ? {
          cleanupInstance: async (context, resolved) => {
            await call({ operation: "cleanup", context, resolved });
          },
        }
      : {}),
    ...(has("sign_in_command")
      ? {
          signInCommand: async (context, resolved) =>
            SignInCommandSchema.parse(
              (await call({ operation: "sign_in_command", context, resolved })) ?? undefined,
            ),
        }
      : {}),
  };
}
