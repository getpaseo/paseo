import { z } from "zod";
import { JsonWireValueSchema } from "@getpaseo/protocol/provider-config";
import { missingRequiredSecrets } from "./fields.js";
import { ProviderInstanceConfigurationError, type InstanceHookAdapter } from "./hook-adapter.js";
import {
  ResolvedInstanceSchema,
  type WorkerInstanceCall,
  type WorkerInstanceMetadata,
} from "../worker.js";

const SignInCommandSchema = z.array(z.string()).optional();

const WorkerContextResultSchema = z.union([
  z.object({ invalid: z.string() }),
  z.object({
    settings: z.record(z.string(), JsonWireValueSchema),
    secrets: z.record(z.string(), z.string()),
  }),
]);

/**
 * Adapts hooks that run in a plugin's worker. The worker owns the settings schema, so settings
 * are validated there and the daemon only checks the required secrets of the fields it was given.
 */
export function createWorkerInstanceAdapter(options: {
  id: string;
  metadata: WorkerInstanceMetadata;
  call: WorkerInstanceCall;
}): InstanceHookAdapter {
  const { id, metadata, call } = options;
  const fields = metadata.fields ?? [];
  const declares = (operation: WorkerInstanceMetadata["operations"][number]) =>
    metadata.operations.includes(operation);
  return {
    fields: metadata.fields,
    async contextFor(input) {
      if (!declares("context")) return { settings: input.settings, secrets: {} };
      const result = WorkerContextResultSchema.parse(await call({ operation: "context", input }));
      if ("invalid" in result) {
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" has invalid settings: ${result.invalid}`,
        );
      }
      return result;
    },
    assertLaunchable({ settings, secrets }) {
      const missing = missingRequiredSecrets(fields, settings, secrets);
      if (missing.length > 0) {
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" is missing required secrets: ${missing.join(", ")}.`,
        );
      }
    },
    ...(declares("resolve")
      ? {
          resolve: async (context) =>
            ResolvedInstanceSchema.parse((await call({ operation: "resolve", context })) ?? {}),
        }
      : {}),
    ...(declares("prepare")
      ? {
          prepare: async (context) => {
            await call({ operation: "prepare", context });
          },
        }
      : {}),
    ...(declares("cleanup")
      ? {
          cleanup: async (context, resolved) => {
            await call({ operation: "cleanup", context, resolved });
          },
        }
      : {}),
    ...(declares("sign_in_command")
      ? {
          signInCommand: async (context, resolved) =>
            SignInCommandSchema.parse(
              (await call({ operation: "sign_in_command", context, resolved })) ?? undefined,
            ),
        }
      : {}),
  };
}
