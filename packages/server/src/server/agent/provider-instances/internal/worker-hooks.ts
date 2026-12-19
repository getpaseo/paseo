import { z } from "zod";
import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  ResolvedInstanceSchema,
  type WorkerInstanceMetadata,
  type WorkerInstanceOperation,
} from "../worker.js";

export type WorkerInstanceCall = (input: {
  operation: WorkerInstanceOperation;
  context: ProviderInstanceContext;
  resolved?: ResolvedProviderInstance;
}) => Promise<unknown>;

const SignInCommandSchema = z.array(z.string()).optional();

// A symbol-keyed property travels with the hooks through spreads and copies, unlike object identity.
const VALIDATED_BY_WORKER = Symbol("validatedByWorker");

type WorkerInstanceHooks = ProviderInstanceHooks & { readonly [VALIDATED_BY_WORKER]: true };

/** Whether these hooks call into a plugin worker, which validates settings with its own schema. */
export function isWorkerInstanceHooks(hooks: ProviderInstanceHooks | undefined): boolean {
  return hooks !== undefined && VALIDATED_BY_WORKER in hooks;
}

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
  const hooks: WorkerInstanceHooks = {
    [VALIDATED_BY_WORKER]: true,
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
  return hooks;
}
