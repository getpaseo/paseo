import { create } from "zustand";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { workspaceTabTargetsEqual } from "@/workspace-tabs/identity";

/**
 * How many destinations the window keeps. Obsidian's history is similarly bounded; the oldest
 * entries fall off once a session has visited this many tabs.
 */
export const MAX_NAVIGATION_HISTORY_ENTRIES = 50;

/**
 * A tab the user has viewed, in visit order. `tabId` is the deterministic workspace tab id, which
 * is also the identity replay uses to reveal an existing tab or open it again.
 */
export interface NavigationHistoryEntry {
  serverId: string;
  workspaceId: string;
  tabId: string;
  target: WorkspaceTabTarget;
}

export type NavigationHistoryAvailability = (entry: NavigationHistoryEntry) => boolean;

interface NavigationHistoryState {
  entries: NavigationHistoryEntry[];
  /** Index of the entry the user last viewed. `-1` while the history is empty. */
  index: number;
  /** The entry a back/forward move is navigating to; recording it must not push a new entry. */
  pendingReplayKey: string | null;
  record: (entry: NavigationHistoryEntry) => void;
  /** Moves one entry back and returns it, or null when there is nowhere to go. */
  back: () => NavigationHistoryEntry | null;
  /** Moves one entry forward and returns it, or null when there is nowhere to go. */
  forward: () => NavigationHistoryEntry | null;
  /** Drops entries whose tab no longer exists, keeping the current entry when possible. */
  prune: (isAvailable: NavigationHistoryAvailability) => void;
  clear: () => void;
}

export function buildNavigationHistoryEntryKey(entry: {
  serverId: string;
  workspaceId: string;
  tabId: string;
}): string {
  return `${entry.serverId}\u0000${entry.workspaceId}\u0000${entry.tabId}`;
}

function normalizeEntry(entry: NavigationHistoryEntry): NavigationHistoryEntry | null {
  const serverId = entry.serverId.trim();
  const workspaceId = entry.workspaceId.trim();
  const tabId = entry.tabId.trim();
  if (!serverId || !workspaceId || !tabId) return null;
  if (entry.target.kind === "new_tab") return null;
  return { serverId, workspaceId, tabId, target: entry.target };
}

function resolvePrunedIndex(input: {
  entries: readonly NavigationHistoryEntry[];
  index: number;
  kept: readonly NavigationHistoryEntry[];
}): number {
  if (input.kept.length === 0) return -1;
  let before = 0;
  for (let entryIndex = 0; entryIndex < input.entries.length; entryIndex += 1) {
    if (entryIndex >= input.index) break;
    const entry = input.entries[entryIndex];
    if (entry && input.kept.includes(entry)) before += 1;
  }
  // When the current entry survived, `before` is its new index. When it was pruned, this points at
  // the nearest entry ahead of it, or clamps to the last one behind it.
  return Math.min(before, input.kept.length - 1);
}

export const useNavigationHistoryStore = create<NavigationHistoryState>()((set, get) => ({
  entries: [],
  index: -1,
  pendingReplayKey: null,

  record: (input) => {
    const entry = normalizeEntry(input);
    if (!entry) return;

    const key = buildNavigationHistoryEntryKey(entry);
    const { entries, index, pendingReplayKey } = get();

    // Replaying an entry through back/forward is not a new visit.
    if (pendingReplayKey === key) {
      set({ pendingReplayKey: null });
      return;
    }

    const current = entries[index];
    if (current && buildNavigationHistoryEntryKey(current) === key) {
      if (!workspaceTabTargetsEqual(current.target, entry.target)) {
        const nextEntries = entries.slice();
        nextEntries[index] = entry;
        set({ entries: nextEntries, pendingReplayKey: null });
      } else if (pendingReplayKey !== null) {
        set({ pendingReplayKey: null });
      }
      return;
    }

    const nextEntries = [...entries.slice(0, index + 1), entry];
    const overflow = Math.max(0, nextEntries.length - MAX_NAVIGATION_HISTORY_ENTRIES);
    const trimmed = overflow > 0 ? nextEntries.slice(overflow) : nextEntries;
    set({ entries: trimmed, index: trimmed.length - 1, pendingReplayKey: null });
  },

  back: () => {
    const { entries, index } = get();
    if (entries.length === 0 || index <= 0) return null;
    const nextIndex = index - 1;
    const entry = entries[nextIndex];
    if (!entry) return null;
    set({ index: nextIndex, pendingReplayKey: buildNavigationHistoryEntryKey(entry) });
    return entry;
  },

  forward: () => {
    const { entries, index } = get();
    if (entries.length === 0 || index >= entries.length - 1) return null;
    const nextIndex = index + 1;
    const entry = entries[nextIndex];
    if (!entry) return null;
    set({ index: nextIndex, pendingReplayKey: buildNavigationHistoryEntryKey(entry) });
    return entry;
  },

  prune: (isAvailable) => {
    const { entries, index, pendingReplayKey } = get();
    if (entries.length === 0) return;

    const kept = entries.filter((entry) => isAvailable(entry));
    if (kept.length === entries.length) return;

    const nextIndex = resolvePrunedIndex({ entries, index, kept });
    const pendingRemoved =
      pendingReplayKey !== null &&
      !kept.some((entry) => buildNavigationHistoryEntryKey(entry) === pendingReplayKey);
    set({
      entries: kept,
      index: nextIndex,
      pendingReplayKey: pendingRemoved ? null : pendingReplayKey,
    });
  },

  clear: () => set({ entries: [], index: -1, pendingReplayKey: null }),
}));

export function useCanNavigateHistoryBack(): boolean {
  return useNavigationHistoryStore((state) => state.index > 0);
}

export function useCanNavigateHistoryForward(): boolean {
  return useNavigationHistoryStore((state) => state.index < state.entries.length - 1);
}

/**
 * A tab is replayable while its tab id still exists in the workspace layout. Closed tabs are
 * dropped instead of opening a terminal or browser tab that no longer has a process or webview.
 */
export function isNavigationHistoryEntryAvailable(entry: NavigationHistoryEntry): boolean {
  const workspaceKey = buildWorkspaceTabPersistenceKey(entry);
  if (!workspaceKey) return false;
  return useWorkspaceLayoutStore.getState().getTabDestination(workspaceKey, entry.tabId) !== null;
}

function replayEntry(entry: NavigationHistoryEntry): void {
  navigateToWorkspace({
    serverId: entry.serverId,
    workspaceId: entry.workspaceId,
    target: entry.target,
  });
}

export function navigateHistoryBack(): boolean {
  const store = useNavigationHistoryStore.getState();
  store.prune(isNavigationHistoryEntryAvailable);
  const entry = store.back();
  if (!entry) return false;
  replayEntry(entry);
  return true;
}

export function navigateHistoryForward(): boolean {
  const store = useNavigationHistoryStore.getState();
  store.prune(isNavigationHistoryEntryAvailable);
  const entry = store.forward();
  if (!entry) return false;
  replayEntry(entry);
  return true;
}
