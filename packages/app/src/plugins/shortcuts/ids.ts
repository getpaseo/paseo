import { PluginIdSchema } from "@getpaseo/protocol/plugin-config";

/**
 * A plugin's action, keybinding and scope ids are bare (`"decision.next"`). In
 * the app's registries they are prefixed with their author, so two plugins never
 * share an id and core's `paseo.*` ids stay core's.
 */
const BARE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
/** The author segment of core's ids. Reserved, so no plugin can have it. */
const CORE_AUTHOR = "paseo";

/** Throws unless `value` is a bare id such as `"open"` or `"decision.next"`. */
export function requireBareId(value: unknown, label: string): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!BARE_ID.test(id)) {
    throw new Error(
      `Invalid ${label}: ${String(value)} (expected a lowercase id like "list.next")`,
    );
  }
  return id;
}

/** The registry id of a plugin's action or keybinding. */
export function pluginRegistryId(pluginId: string, bareId: string): string {
  return `${pluginId}.${bareId}`;
}

/** The scope name a plugin's `useActionScope(name)` and `when: { scope: name }` share. */
export function pluginScopeName(pluginId: string, bareName: string): string {
  return `${pluginId}.${bareName}`;
}

/** The plugin that owns a registry action id, or `null` for core and anything else. */
export function pluginIdOfAction(actionId: string): string | null {
  const dot = actionId.indexOf(".");
  if (dot === -1) return null;
  const author = actionId.slice(0, dot);
  if (author === CORE_AUTHOR) return null;
  return PluginIdSchema.safeParse(author).success ? author : null;
}

/** The scope every mounted plugin surface activates, so its handlers follow its focus. */
export const PLUGIN_SURFACE_SCOPE = "paseo.plugin-surface";
