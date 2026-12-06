/** When a workspace reaches the screen on this client, for `client.on("workspace.opened")`. */
import {
  getFocusedWorkspaceSelection,
  subscribeFocusedWorkspaceSelection,
} from "@/navigation/workspace-route-navigation";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { findWorkspace } from "./workspace";

interface OpenedWorkspace {
  serverId: string;
  workspaceId: string;
}

type Listener = (opened: OpenedWorkspace) => void;

// One watch of the app for every handler, held only while a handler is registered.
const listeners = new Set<Listener>();
let current: OpenedWorkspace | null = null;
let releaseSources: (() => void) | null = null;

/** The workspace on screen, once the session knows it and the stored layouts have loaded. */
function readOpenedWorkspace(): OpenedWorkspace | null {
  const shown = getFocusedWorkspaceSelection();
  if (!shown) return null;
  const workspace = findWorkspace(shown.serverId, shown.workspaceId);
  return workspace ? { serverId: workspace.serverId, workspaceId: workspace.workspaceId } : null;
}

function refresh(): void {
  const next = readOpenedWorkspace();
  if (next?.serverId === current?.serverId && next?.workspaceId === current?.workspaceId) return;
  current = next;
  if (!next) return;
  for (const listener of listeners) listener(next);
}

function watch(listener: Listener): () => void {
  listeners.add(listener);
  if (!releaseSources) {
    current = readOpenedWorkspace();
    const releases = [
      subscribeFocusedWorkspaceSelection(refresh),
      useSessionStore.subscribe(refresh),
      useWorkspaceLayoutStore.persist.onFinishHydration(refresh),
    ];
    releaseSources = () => {
      for (const release of releases) release();
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || !releaseSources) return;
    releaseSources();
    releaseSources = null;
    current = null;
  };
}

/**
 * Calls `onOpened` once for each workspace of `serverId` that is opened on this client while the
 * watch lasts, starting with the one on screen now. Calls run after the change that opened the
 * workspace, never inside a store or navigation update, and never after `stop` or `lifetime` ends.
 */
export function watchOpenedWorkspaces(
  serverId: string,
  lifetime: AbortSignal,
  onOpened: (workspaceId: string) => void,
): () => void {
  if (lifetime.aborted) return () => {};
  const delivered = new Set<string>();
  let active = true;

  function deliver(opened: OpenedWorkspace): void {
    if (opened.serverId !== serverId || delivered.has(opened.workspaceId)) return;
    delivered.add(opened.workspaceId);
    queueMicrotask(() => {
      if (active) onOpened(opened.workspaceId);
    });
  }

  const unwatch = watch(deliver);
  // A watch that starts while a workspace is on screen gets it, after the caller returns.
  queueMicrotask(() => {
    if (active && current) deliver(current);
  });

  const stop = () => {
    if (!active) return;
    active = false;
    lifetime.removeEventListener("abort", stop);
    unwatch();
  };
  lifetime.addEventListener("abort", stop, { once: true });
  return stop;
}
