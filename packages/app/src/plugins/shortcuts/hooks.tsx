import type {
  PluginActionHandler,
  PluginActionHandlerOptions,
  PluginActionScope,
  PluginActionScopeOptions,
} from "@getpaseo/plugin/client";
import type { ShortcutProps } from "@getpaseo/plugin/client/ui";
import type { ReactElement } from "react";
import { type ScopeActivation, useActionHandler, useActionScope } from "@/actions";
import { useShortcutKeys } from "@/keyboard";
import { Shortcut as ShortcutBadge } from "@/components/ui/shortcut";
import { pluginRegistryId, pluginScopeName, requireBareId } from "./ids";

/** `useActionScope`, `useActionHandler` and `Shortcut` as one installation's code sees them. */
export interface PluginShortcutRuntime {
  useActionScope(name: string, options?: PluginActionScopeOptions): PluginActionScope | null;
  useActionHandler(
    action: string,
    handler: PluginActionHandler,
    options?: PluginActionHandlerOptions,
  ): void;
  Shortcut(props: ShortcutProps): ReactElement | null;
}

/**
 * Binds the shortcut hooks to one plugin, so the plugin names its actions and
 * scopes by bare id. `hasAction` reads the plugin's current `addAction`
 * registrations; naming any other action throws at render.
 */
export function createPluginShortcutRuntime(input: {
  pluginId: string;
  hasAction(actionId: string): boolean;
  isSkippedAction?(actionId: string): boolean;
}): PluginShortcutRuntime {
  const { pluginId } = input;

  function requireActionId(action: string): string {
    if (!input.hasAction(action)) {
      throw new Error(`Unknown action "${action}": add it with client.addAction first`);
    }
    return pluginRegistryId(pluginId, action);
  }

  return {
    useActionScope(name, options = {}) {
      const scope = pluginScopeName(pluginId, requireBareId(name, "action scope name"));
      const activation = useActionScope(scope, { active: options.active ?? true });
      return activation as PluginActionScope | null;
    },
    useActionHandler(action, handler, options = {}) {
      const skipped = input.isSkippedAction?.(action) ?? false;
      const actionId = skipped ? "" : requireActionId(action);
      useActionHandler(actionId, () => handler({ action }), {
        enabled: skipped ? false : (options.enabled ?? true),
        ...(options.scope !== undefined ? { scope: options.scope as ScopeActivation | null } : {}),
      });
    },
    Shortcut({ action }) {
      const skipped = input.isSkippedAction?.(action) ?? false;
      const keys = useShortcutKeys(skipped ? "" : requireActionId(action));
      return keys ? <ShortcutBadge chord={keys} /> : null;
    },
  };
}
