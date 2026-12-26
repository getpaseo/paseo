import { createStore } from "zustand/vanilla";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { panelResourceKey } from "@/panels/panel-manifest";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

/** Maximum closed tabs kept per workspace on this client. */
export const MAX_CLOSED_TABS_PER_WORKSPACE = 10;

export interface ClosedWorkspaceTabEntry {
  id: string;
  target: WorkspaceTabTarget;
  tabState?: JsonValue;
  paneId: string;
  index: number;
  afterTabId?: string;
  closeKind: "tab" | "archive" | "layout-only";
  agentSnapshot?: Agent;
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
  // Active Undo batches keep every closed tab from the batch (uncapped) so bulk Undo
  // restores the full set even when the 10-entry shortcut stack trims older items.
  const batchesByWorkspace = new Map<string, Map<string, ClosedWorkspaceTabEntry[]>>();

  function pruneBatchEntries(
    workspaceKey: string,
    predicate: (entry: ClosedWorkspaceTabEntry) => boolean,
  ): void {
    const workspaceBatches = batchesByWorkspace.get(workspaceKey);
    if (!workspaceBatches) return;
    for (const [batchId, list] of workspaceBatches) {
      const next = list.filter((entry) => !predicate(entry));
      if (next.length === 0) {
        workspaceBatches.delete(batchId);
      } else if (next.length !== list.length) {
        workspaceBatches.set(batchId, next);
      }
    }
    if (workspaceBatches.size === 0) {
      batchesByWorkspace.delete(workspaceKey);
    }
  }

  function push(workspaceKey: string, entries: readonly ClosedWorkspaceTabEntry[]): void {
    const recoverable = entries.filter((entry) => isRecoverableClosedTabTarget(entry.target));
    if (!workspaceKey || recoverable.length === 0) return;

    const incomingKeys = new Set(recoverable.map((entry) => panelResourceKey(entry.target)));
    pruneBatchEntries(workspaceKey, (entry) => incomingKeys.has(panelResourceKey(entry.target)));

    for (const entry of recoverable) {
      if (!entry.batchId) continue;
      let workspaceBatches = batchesByWorkspace.get(workspaceKey);
      if (!workspaceBatches) {
        workspaceBatches = new Map();
        batchesByWorkspace.set(workspaceKey, workspaceBatches);
      }
      const batch = workspaceBatches.get(entry.batchId) ?? [];
      batch.push(entry);
      workspaceBatches.set(entry.batchId, batch);
    }

    store.setState((state) => {
      const existing = state[workspaceKey] ?? [];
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

  function peek(workspaceKey: string): ClosedWorkspaceTabEntry | null {
    const current = store.getState()[workspaceKey];
    return current?.[0] ?? null;
  }

  function getBatch(workspaceKey: string, batchId: string): ClosedWorkspaceTabEntry[] {
    const current: ClosedWorkspaceTabEntry[] = store.getState()[workspaceKey] ?? [];
    return current.filter((entry) => entry.batchId === batchId);
  }

  function pop(workspaceKey: string): ClosedWorkspaceTabEntry | null {
    const current = store.getState()[workspaceKey];
    if (!current || current.length === 0) return null;
    const [head, ...rest] = current;
    if (head) {
      pruneBatchEntries(workspaceKey, (entry) => entry.id === head.id);
    }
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
    const workspaceBatches = batchesByWorkspace.get(workspaceKey);
    const activeBatch = workspaceBatches?.get(batchId) ?? null;
    if (workspaceBatches) {
      workspaceBatches.delete(batchId);
      if (workspaceBatches.size === 0) {
        batchesByWorkspace.delete(workspaceKey);
      }
    }

    const current = store.getState()[workspaceKey];
    const stackedMatches = current?.filter((entry) => entry.batchId === batchId) ?? [];
    if (stackedMatches.length > 0) {
      store.setState((state) => {
        const remaining = (state[workspaceKey] ?? []).filter((entry) => entry.batchId !== batchId);
        if (remaining.length === 0) {
          const { [workspaceKey]: _removed, ...rest } = state;
          return rest;
        }
        return { ...state, [workspaceKey]: remaining };
      }, true);
    }

    if (activeBatch && activeBatch.length > 0) {
      return [...activeBatch];
    }
    // Fall back to oldest-to-newest order from the shortcut stack.
    return stackedMatches.toReversed();
  }

  function discardBatch(workspaceKey: string, batchId: string): void {
    const workspaceBatches = batchesByWorkspace.get(workspaceKey);
    if (!workspaceBatches) return;
    workspaceBatches.delete(batchId);
    if (workspaceBatches.size === 0) {
      batchesByWorkspace.delete(workspaceKey);
    }
  }

  function removeEntry(workspaceKey: string, entryId: string): void {
    pruneBatchEntries(workspaceKey, (entry) => entry.id === entryId);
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
    batchesByWorkspace.delete(workspaceKey);
    store.setState((state) => {
      if (!(workspaceKey in state)) return state;
      const { [workspaceKey]: _removed, ...rest } = state;
      return rest;
    }, true);
  }

  return {
    store,
    push,
    peek,
    getBatch,
    pop,
    takeBatch,
    discardBatch,
    removeEntry,
    clearWorkspace,
  };
}
