import { createStore } from "zustand/vanilla";
import { panelResourceKey } from "@/panels/panel-manifest";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

/** Maximum closed tabs kept per workspace on this client. */
export const MAX_CLOSED_TABS_PER_WORKSPACE = 10;

export interface ClosedWorkspaceTabEntry {
  id: string;
  target: WorkspaceTabTarget;
  paneId: string;
  index: number;
  afterTabId?: string;
  closeKind: "tab" | "archive" | "layout-only";
  agentSnapshot?: Agent;
  archivePromise?: Promise<void>;
  batchId?: string;
}

export type ClosedTabsByWorkspace = Readonly<
  Record<string, readonly ClosedWorkspaceTabEntry[] | undefined>
>;

/**
 * Tabs whose contents can be restored without reviving a dead process, discarded draft,
 * ephemeral launcher, or destroyed resident browser view.
 */
export function isRecoverableClosedTabTarget(target: WorkspaceTabTarget): boolean {
  switch (target.kind) {
    case "terminal":
    case "draft":
    case "new_tab":
    case "browser":
      return false;
    case "agent":
    case "provider_subagent":
    case "changes_tree":
    case "files":
    case "pull_request":
    case "file":
    case "working_diff":
    case "plugin":
    case "setup":
    case "commit_diff":
      return true;
  }
}

export function createClosedWorkspaceTabsStore() {
  const store = createStore<ClosedTabsByWorkspace>(() => ({}));

  function push(workspaceKey: string, entries: readonly ClosedWorkspaceTabEntry[]): void {
    const recoverable = entries.filter((entry) => isRecoverableClosedTabTarget(entry.target));
    if (!workspaceKey || recoverable.length === 0) return;

    store.setState((state) => {
      const existing = state[workspaceKey] ?? [];
      const incomingKeys = new Set(recoverable.map((entry) => panelResourceKey(entry.target)));
      const deduplicated = existing.filter(
        (entry) => !incomingKeys.has(panelResourceKey(entry.target)),
      );
      // Incoming entries are ordered oldest-to-newest; most recent sits at index 0.
      const next = [...recoverable.toReversed(), ...deduplicated].slice(
        0,
        MAX_CLOSED_TABS_PER_WORKSPACE,
      );
      return { ...state, [workspaceKey]: next };
    });
  }

  function pop(workspaceKey: string): ClosedWorkspaceTabEntry | null {
    const current = store.getState()[workspaceKey];
    if (!current || current.length === 0) return null;
    const [head, ...rest] = current;
    store.setState((state) => {
      if (rest.length === 0) {
        const { [workspaceKey]: _removed, ...remaining } = state;
        return remaining;
      }
      return { ...state, [workspaceKey]: rest };
    }, true);
    return head ?? null;
  }

  function takeBatch(workspaceKey: string, batchId: string): ClosedWorkspaceTabEntry[] {
    const current = store.getState()[workspaceKey];
    if (!current || current.length === 0) return [];
    const matched = current.filter((entry) => entry.batchId === batchId);
    if (matched.length === 0) return [];
    store.setState((state) => {
      const remaining = (state[workspaceKey] ?? []).filter((entry) => entry.batchId !== batchId);
      if (remaining.length === 0) {
        const { [workspaceKey]: _removed, ...rest } = state;
        return rest;
      }
      return { ...state, [workspaceKey]: remaining };
    }, true);
    // Return oldest-to-newest so reopening restores original tab order.
    return matched.toReversed();
  }

  function removeEntry(workspaceKey: string, entryId: string): void {
    store.setState((state) => {
      const current = state[workspaceKey];
      if (!current || !current.some((entry) => entry.id === entryId)) return state;
      const remaining = current.filter((entry) => entry.id !== entryId);
      if (remaining.length === 0) {
        const { [workspaceKey]: _removed, ...rest } = state;
        return rest;
      }
      return { ...state, [workspaceKey]: remaining };
    }, true);
  }

  function clearWorkspace(workspaceKey: string): void {
    store.setState((state) => {
      if (!(workspaceKey in state)) return state;
      const { [workspaceKey]: _removed, ...rest } = state;
      return rest;
    }, true);
  }

  return {
    store,
    push,
    pop,
    takeBatch,
    removeEntry,
    clearWorkspace,
  };
}
