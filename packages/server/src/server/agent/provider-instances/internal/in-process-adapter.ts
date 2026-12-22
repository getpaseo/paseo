import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import { buildInstanceContext } from "./fields.js";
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
  return {
    fields: hooks?.instanceSettings?.fields,
    contextFor({ settings, stored }) {
      const context = buildInstanceContext({
        instanceSettings: hooks?.instanceSettings,
        settings,
        stored,
      });
      if ("invalid" in context) {
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" has invalid settings: ${context.invalid}`,
          { cause: context.cause },
        );
      }
      return context;
    },
    resolve: hooks?.resolveInstance?.bind(hooks),
    prepare: hooks?.prepareInstance?.bind(hooks),
    cleanup: hooks?.cleanupInstance?.bind(hooks),
    signInCommand: hooks?.signInCommand?.bind(hooks),
  };
}
