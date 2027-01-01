import type { PluginText } from "@getpaseo/plugin/client";
import type { ActionHandler, ActionRegistry } from "@/actions";
import type { KeybindingRegistry } from "@/keyboard";
import type { PluginActionEntry, PluginKeybindingEntry } from "../types";
import { pluginRegistryId, pluginScopeName } from "./ids";

/** What the sync reads from an installation. */
export interface PluginShortcutInstallation {
  id: string;
  serverId: string;
  locale: string;
  i18n: { resolve(text: PluginText, locale?: string): string };
  actions: readonly PluginActionEntry[];
  keybindings: readonly PluginKeybindingEntry[];
}

export interface PluginShortcutSource<Plugin extends PluginShortcutInstallation> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly Plugin[];
}

export interface ConnectPluginShortcutsInput<Plugin extends PluginShortcutInstallation> {
  plugins: PluginShortcutSource<Plugin>;
  actions: ActionRegistry;
  keybindings: KeybindingRegistry;
  /** Runs `action` on `plugin`'s host. */
  run(plugin: Plugin, action: PluginActionEntry): ReturnType<ActionHandler>;
}

interface Registration {
  /** What the registration was made from; a change re-registers it. */
  readonly version: string;
  dispose(): void;
}

/**
 * Keeps the app's action and keybinding registries in step with every
 * installed plugin: each installation registers its actions and keybindings
 * under the plugin's namespace, owned by its host. Mount it after core has
 * registered, so a plugin default never takes a core shortcut.
 */
export function connectPluginShortcuts<Plugin extends PluginShortcutInstallation>(
  input: ConnectPluginShortcutsInput<Plugin>,
): () => void {
  const { actions, keybindings } = input;
  let registrations = new Map<object, Registration>();

  function registerAction(plugin: Plugin, action: PluginActionEntry, title: string): Registration {
    return {
      version: title,
      dispose: actions.registerAction({
        id: pluginRegistryId(plugin.id, action.id),
        title,
        context: action.context,
        owner: plugin.serverId,
        ...(action.run ? { run: () => input.run(plugin, action) } : {}),
      }),
    };
  }

  function registerKeybinding(plugin: Plugin, binding: PluginKeybindingEntry): Registration {
    return {
      version: "",
      dispose: keybindings.registerBinding({
        // COMPAT(pluginCommandShortcut): added in v0.20.1, remove after 2027-06-10.
        id: binding.legacyCommandId
          ? `plugin:${plugin.id}:${binding.legacyCommandId}`
          : pluginRegistryId(plugin.id, binding.id),
        actionId: pluginRegistryId(plugin.id, binding.action),
        combo: binding.combo,
        owner: plugin.serverId,
        ...(binding.scope ? { when: { scope: pluginScopeName(plugin.id, binding.scope) } } : {}),
      }),
    };
  }

  function sync(): void {
    const wanted: Array<{ key: object; version: string; register(): Registration }> = [];
    for (const plugin of input.plugins.getSnapshot()) {
      for (const action of plugin.actions) {
        const title = plugin.i18n.resolve(action.title, plugin.locale);
        wanted.push({
          key: action,
          version: title,
          register: () => registerAction(plugin, action, title),
        });
      }
      for (const binding of plugin.keybindings) {
        wanted.push({
          key: binding,
          version: "",
          register: () => registerKeybinding(plugin, binding),
        });
      }
    }
    const next = new Map<object, Registration>();
    const kept = new Set<object>();
    for (const entry of wanted) {
      const current = registrations.get(entry.key);
      if (current?.version === entry.version) kept.add(entry.key);
    }
    // Remove first, so a reinstalled plugin's new entries never meet its old ones.
    for (const [key, registration] of registrations) {
      if (!kept.has(key)) registration.dispose();
    }
    for (const entry of wanted) {
      const current = kept.has(entry.key) ? registrations.get(entry.key) : undefined;
      if (current) {
        next.set(entry.key, current);
        continue;
      }
      try {
        next.set(entry.key, entry.register());
      } catch (error) {
        console.warn("[Plugins] Could not register a shortcut", error);
      }
    }
    registrations = next;
  }

  sync();
  const unsubscribe = input.plugins.subscribe(sync);
  return () => {
    unsubscribe();
    for (const registration of registrations.values()) registration.dispose();
    registrations = new Map();
  };
}
