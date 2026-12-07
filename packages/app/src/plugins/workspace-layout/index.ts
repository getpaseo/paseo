/**
 * A plugin's handle on a workspace's panes and tabs. A facade: opening, moving, closing and
 * revealing belong to the layout store and `workspace-tabs`, so what a plugin does behaves as the
 * same action in the UI.
 */
import type { PluginWorkspaceLayout, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import type { PluginWorkspaceLayoutSource } from "@getpaseo/plugin/client/host";
import { replaceEqualDeep } from "@tanstack/react-query";
import type { InstalledPlugin } from "../types";
import {
  closePane,
  closeTab,
  focusTab,
  hideExplorer,
  moveTab,
  openTab,
  showExplorer,
  toggleExplorer,
} from "./internal/commands";
import { resolvePanel } from "./internal/panels";
import { readState, subscribeStateSources, UNAVAILABLE_STATE } from "./internal/state";
import { findWorkspace, requireWorkspace } from "./internal/workspace";

const sources = new WeakMap<AbortSignal, PluginWorkspaceLayoutSource>();

/** One source per installation, and one handle per workspace id within it. */
export function pluginWorkspaceLayoutSource(plugin: InstalledPlugin): PluginWorkspaceLayoutSource {
  const lifetime = plugin.lifetime.signal;
  let source = sources.get(lifetime);
  if (!source) {
    const caller = { serverId: plugin.serverId, pluginId: plugin.id, lifetime };
    const handles = new Map<string, PluginWorkspaceLayout>();
    source = {
      layout(workspaceId) {
        let handle = handles.get(workspaceId);
        if (!handle) {
          handle = createHandle(caller, workspaceId);
          handles.set(workspaceId, handle);
        }
        return handle;
      },
    };
    sources.set(lifetime, source);
  }
  return source;
}

// No method reads `this`: plugins pass them around as plain functions.
function createHandle(
  caller: { serverId: string; pluginId: string; lifetime: AbortSignal },
  workspaceId: string,
): PluginWorkspaceLayout {
  const require = () => requireWorkspace(caller.serverId, workspaceId);
  let last: PluginWorkspaceLayoutState = UNAVAILABLE_STATE;

  function get(): PluginWorkspaceLayoutState {
    const workspace = findWorkspace(caller.serverId, workspaceId);
    last = workspace ? replaceEqualDeep(last, readState(workspace)) : UNAVAILABLE_STATE;
    return last;
  }

  return Object.freeze({
    workspaceId,
    open: (target, options) => openTab(require(), resolvePanel(caller, target), options),
    focus: (tabId) => focusTab(require(), tabId),
    close: (tabId) => closeTab(require(), tabId),
    move: (tabId, placement) => moveTab(require(), tabId, placement),
    closePane: (paneId) => closePane(require(), paneId),
    explorer: Object.freeze({
      show: () => showExplorer(require()),
      hide: () => hideExplorer(require()),
      toggle: () => toggleExplorer(require()),
    }),
    get,
    subscribe(listener) {
      if (caller.lifetime.aborted) return () => {};
      let seen = get();
      const release = subscribeStateSources(() => {
        const next = get();
        if (next === seen) return;
        seen = next;
        listener({ type: "changed" });
      });
      // A stopped plugin hears nothing more, as with every other subscription it holds.
      const stop = () => {
        caller.lifetime.removeEventListener("abort", stop);
        release();
      };
      caller.lifetime.addEventListener("abort", stop, { once: true });
      return stop;
    },
  } satisfies PluginWorkspaceLayout);
}
