import type { PluginText } from "../text.js";
import type {
  PluginAgentCommandContext,
  PluginGlobalCommandContext,
  PluginIcon,
  PluginWorkspaceCommandContext,
} from "./contracts.js";

interface PluginActionBase<Text extends PluginText = string> {
  /** Unique within the plugin, such as `"open"` or `"decision.next"`. Paseo adds the plugin's namespace. */
  id: string;
  /** The action's name in Settings → Shortcuts and on its Command Center rows. */
  title: Text;
  icon?: PluginIcon;
}

/**
 * Something the user can do, by its keybindings or a Command Center row. `context` says where it
 * runs, and `run` receives the matching command context. A mounted surface can take the action
 * first with `useActionHandler`; `run` handles it when no handler does. An action without `run`
 * does something only while a handler is mounted.
 */
export type PluginActionContribution<Text extends PluginText = string> =
  | (PluginActionBase<Text> & {
      context: "global";
      run?(context: PluginGlobalCommandContext): void | Promise<void>;
    })
  | (PluginActionBase<Text> & {
      context: "workspace";
      run?(context: PluginWorkspaceCommandContext): void | Promise<void>;
    })
  | (PluginActionBase<Text> & {
      context: "agent";
      run?(context: PluginAgentCommandContext): void | Promise<void>;
    });

/** When a keybinding applies. */
export interface PluginKeybindingWhen {
  /** Only while a mounted surface has this scope active, by `useActionScope(scope)`. */
  scope?: string;
}

/**
 * Keys that run one of the plugin's actions, such as `"Mod+Shift+I"` or `"J"`. Users can change
 * them in Settings → Shortcuts.
 */
export interface PluginKeybindingContribution {
  /** The id of an action this plugin added. */
  action: string;
  combo: string;
  /**
   * The id Settings saves the user's keys under. The first binding of an action defaults to the
   * action's id; a second binding of the same action must pass its own. Keep it across versions.
   */
  id?: string;
  when?: PluginKeybindingWhen;
}

declare const pluginActionScope: unique symbol;
/** One mounted component's active scope, from `useActionScope`. */
export interface PluginActionScope {
  readonly [pluginActionScope]: true;
}

export interface PluginActionScopeOptions {
  /** Defaults to `true`. */
  active?: boolean;
}

export interface PluginActionEvent {
  /** The action's id, as the plugin added it. */
  action: string;
}

/** Return it, synchronously, to leave the action to the next handler or its `run`. */
export interface PluginActionDeclined {
  handled: false;
}

/** Returning nothing, or a promise, takes the action. */
export type PluginActionHandler = (
  event: PluginActionEvent,
) => void | PluginActionDeclined | Promise<void>;

export interface PluginActionHandlerOptions {
  /** Defaults to `true`. A disabled handler leaves the action to the next one. */
  enabled?: boolean;
  /**
   * The scope this handler belongs to: it runs only while that scope is active. Defaults to the
   * surface the component is mounted in. `null` keeps the handler off.
   */
  scope?: PluginActionScope | null;
}
