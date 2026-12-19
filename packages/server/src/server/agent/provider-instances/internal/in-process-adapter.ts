import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { missingRequiredSecrets, visibleSecrets } from "./fields.js";
import { ProviderInstanceConfigurationError, type InstanceHookAdapter } from "./hook-adapter.js";

/**
 * Adapts hooks that run in the daemon. Their settings schema lives here, so the adapter validates
 * the saved settings and shows the hooks only the secrets of visible fields.
 */
export function createInProcessAdapter(options: {
  id: string;
  hooks: ProviderInstanceHooks | undefined;
}): InstanceHookAdapter {
  const { id, hooks } = options;
  const fields = hooks?.instanceSettings?.fields;
  const schema = hooks?.instanceSettings?.schema;
  return {
    fields,
    contextFor({ settings, stored }) {
      const parsed = schema ? parseSettings(id, schema, settings) : settings;
      return { settings: parsed, secrets: visibleSecrets(fields ?? [], parsed, stored) };
    },
    assertLaunchable({ settings, secrets }) {
      const missing = missingRequiredSecrets(fields ?? [], settings, secrets);
      if (missing.length > 0) {
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" is missing required secrets: ${missing.join(", ")}.`,
        );
      }
    },
    resolve: hooks?.resolveInstance?.bind(hooks),
    prepare: hooks?.prepareInstance?.bind(hooks),
    cleanup: hooks?.cleanupInstance?.bind(hooks),
    signInCommand: hooks?.signInCommand?.bind(hooks),
  };
}

function parseSettings(
  id: string,
  schema: NonNullable<ProviderInstanceHooks["instanceSettings"]>["schema"],
  settings: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const parsed = schema.safeParse(settings);
  if (!parsed.success) {
    throw new ProviderInstanceConfigurationError(
      `Provider "${id}" has invalid settings: ${parsed.error.message}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}
