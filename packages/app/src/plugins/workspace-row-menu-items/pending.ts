import { useCallback, useSyncExternalStore } from "react";
import type { InstalledPlugin } from "../types";

type RowMenuItem = InstalledPlugin["workspaceRowMenuItems"][number];

/**
 * Workspaces whose button press has not settled, by registered item. It lives outside the button,
 * which unmounts when the pointer leaves the row. A reload registers a new item, so an action that
 * never settles does not outlast its plugin.
 */
const pendingWorkspaces = new WeakMap<RowMenuItem, Set<string>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isRowButtonPending(item: RowMenuItem, workspaceId: string): boolean {
  return pendingWorkspaces.get(item)?.has(workspaceId) ?? false;
}

/** Runs the action, unless this item's last one for the workspace has yet to settle. */
export async function runRowButtonAction(
  item: RowMenuItem,
  workspaceId: string,
  action: () => Promise<void>,
): Promise<void> {
  const pending = pendingWorkspaces.get(item) ?? new Set<string>();
  if (pending.has(workspaceId)) return;
  pendingWorkspaces.set(item, pending.add(workspaceId));
  notify();
  try {
    await action();
  } finally {
    pending.delete(workspaceId);
    notify();
  }
}

export function useRowButtonPending(item: RowMenuItem, workspaceId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    useCallback(() => isRowButtonPending(item, workspaceId), [item, workspaceId]),
    () => false,
  );
}
