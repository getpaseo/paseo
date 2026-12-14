/**
 * A plugin's action, keybinding and scope ids are bare (`"decision.next"`). In
 * the app's registries they live under the plugin's namespace, so two plugins
 * never share an id and core's `paseo/*` ids stay core's.
 */
const BARE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
const NAMESPACE_PREFIX = "plugin-";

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

function namespace(pluginId: string): string {
  return `${NAMESPACE_PREFIX}${pluginId}`;
}

/** The registry id of a plugin's action or keybinding. */
export function pluginRegistryId(pluginId: string, bareId: string): string {
  return `${namespace(pluginId)}/${bareId}`;
}

/** The scope name a plugin's `useActionScope(name)` and `when: { scope: name }` share. */
export function pluginScopeName(pluginId: string, bareName: string): string {
  return `${namespace(pluginId)}/${bareName}`;
}

/** The plugin that owns a registry action id, or `null` for core and anything else. */
export function pluginIdOfAction(actionId: string): string | null {
  if (!actionId.startsWith(NAMESPACE_PREFIX)) return null;
  const slash = actionId.indexOf("/");
  return slash === -1 ? null : actionId.slice(NAMESPACE_PREFIX.length, slash);
}

/** The scope every mounted plugin surface activates, so its handlers follow its focus. */
export const PLUGIN_SURFACE_SCOPE = "paseo/plugin-surface";
