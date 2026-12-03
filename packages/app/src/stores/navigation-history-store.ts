import { create } from "zustand";
import { panelResourceKey } from "@/panels/panel-manifest";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  buildWorkspaceTabPersistenceKey,
  type WorkspaceTab,
  type WorkspaceTabTarget,
} from "@/workspace-tabs/model";
import { workspaceTabTargetsEqual } from "@/workspace-tabs/identity";

/**
 * How many destinations the window keeps. Obsidian's history is similarly bounded; the oldest
 * entries fall off once a session has visited this many tabs.
 */
export const MAX_NAVIGATION_HISTORY_ENTRIES = 50;

/**
 * A tab the user has viewed, in visit order. `tabId` is the workspace tab id at the time of the
 * visit; replay resolves the tab again so a replaced target can never be mistaken for this one.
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
  /**
   * Entries a superseded replay was heading to. A quick second Back/Forward overwrites
   * `pendingReplayKey`; the intermediate destination may still settle, and recording it would
   * truncate the forward stack.
   */
  staleReplayKeys: string[];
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

function findLiveTab(entry: NavigationHistoryEntry): WorkspaceTab | null {
  const workspaceKey = buildWorkspaceTabPersistenceKey(entry);
  if (!workspaceKey) return null;
  const state = useWorkspaceLayoutStore.getState();
  const sheet = state.sheetsByWorkspace[workspaceKey]?.find(
    (candidate) => candidate.tab.tabId === entry.tabId,
  );
  if (sheet) return sheet.tab;
  return state.getWorkspaceTabs(workspaceKey).find((tab) => tab.tabId === entry.tabId) ?? null;
}

/**
 * The target replay should use. A tab id can be kept while the tab's target changes (a file
 * preview replaced by another file, a draft retargeted to its created agent). The entry only
 * counts as the same destination when the live tab still holds the same resource; otherwise
 * replaying the stored target would reopen content the user already replaced.
 */
function resolveLiveTarget(entry: NavigationHistoryEntry): WorkspaceTabTarget | null {
  const tab = findLiveTab(entry);
  if (!tab) return null;
  return panelResourceKey(tab.target) === panelResourceKey(entry.target) ? tab.target : null;
}

function mergeAdjacentEntries(entries: readonly NavigationHistoryEntry[]): {
  merged: NavigationHistoryEntry[];
  keptIndexToMergedIndex: Map<number, number>;
} {
  const merged: NavigationHistoryEntry[] = [];
  const keptIndexToMergedIndex = new Map<number, number>();
  for (const [keptIndex, entry] of entries.entries()) {
    const last = merged.at(-1);
    if (last && buildNavigationHistoryEntryKey(last) === buildNavigationHistoryEntryKey(entry)) {
      keptIndexToMergedIndex.set(keptIndex, merged.length - 1);
      continue;
    }
    merged.push(entry);
    keptIndexToMergedIndex.set(keptIndex, merged.length - 1);
  }
  return { merged, keptIndexToMergedIndex };
}

function resolveKeptIndex(input: {
  entries: readonly NavigationHistoryEntry[];
  index: number;
  keptIndexByEntryIndex: ReadonlyMap<number, number>;
}): number {
  const { entries, index, keptIndexByEntryIndex } = input;
  if (keptIndexByEntryIndex.size === 0) return -1;

  const currentOriginalIndex = index >= 0 && index < entries.length ? index : -1;
  if (currentOriginalIndex >= 0) {
    const direct = keptIndexByEntryIndex.get(currentOriginalIndex);
    if (direct !== undefined) return direct;
  }

  // The current entry was pruned: prefer the nearest entry ahead, then the nearest one behind.
  for (
    let entryIndex = Math.max(0, currentOriginalIndex + 1);
    entryIndex < entries.length;
    entryIndex += 1
  ) {
    const mapped = keptIndexByEntryIndex.get(entryIndex);
    if (mapped !== undefined) return mapped;
  }
  for (
    let entryIndex = Math.min(entries.length - 1, currentOriginalIndex - 1);
    entryIndex >= 0;
    entryIndex -= 1
  ) {
    const mapped = keptIndexByEntryIndex.get(entryIndex);
    if (mapped !== undefined) return mapped;
  }
  return -1;
}

export const useNavigationHistoryStore = create<NavigationHistoryState>()((set, get) => ({
  entries: [],
  index: -1,
  pendingReplayKey: null,
  staleReplayKeys: [],

  record: (input) => {
    const entry = normalizeEntry(input);
    if (!entry) return;

    const key = buildNavigationHistoryEntryKey(entry);
    const { entries, index, pendingReplayKey, staleReplayKeys } = get();

    // Replaying an entry through back/forward is not a new visit.
    if (pendingReplayKey === key) {
      set({ pendingReplayKey: null, staleReplayKeys: [] });
      return;
    }

    // A quick second Back/Forward can leave an earlier replay destination settling. Ignoring it
    // keeps the forward stack intact.
    if (staleReplayKeys.includes(key)) {
      set({ staleReplayKeys: staleReplayKeys.filter((candidate) => candidate !== key) });
      return;
    }

    const current = entries[index];
    if (current && buildNavigationHistoryEntryKey(current) === key) {
      if (!workspaceTabTargetsEqual(current.target, entry.target)) {
        const nextEntries = entries.slice();
        nextEntries[index] = entry;
        set({ entries: nextEntries, pendingReplayKey: null, staleReplayKeys: [] });
      } else if (pendingReplayKey !== null || staleReplayKeys.length > 0) {
        set({ pendingReplayKey: null, staleReplayKeys: [] });
      }
      return;
    }

    const nextEntries = [...entries.slice(0, index + 1), entry];
    const overflow = Math.max(0, nextEntries.length - MAX_NAVIGATION_HISTORY_ENTRIES);
    const trimmed = overflow > 0 ? nextEntries.slice(overflow) : nextEntries;
    set({
      entries: trimmed,
      index: trimmed.length - 1,
      pendingReplayKey: null,
      staleReplayKeys: [],
    });
  },

  back: () => {
    const { entries, index, pendingReplayKey, staleReplayKeys } = get();
    if (entries.length === 0 || index <= 0) return null;
    const nextIndex = index - 1;
    const entry = entries[nextIndex];
    if (!entry) return null;
    const key = buildNavigationHistoryEntryKey(entry);
    const superseded =
      pendingReplayKey !== null && pendingReplayKey !== key
        ? [
            ...staleReplayKeys.filter((candidate) => candidate !== pendingReplayKey),
            pendingReplayKey,
          ]
        : staleReplayKeys;
    set({ index: nextIndex, pendingReplayKey: key, staleReplayKeys: superseded });
    return entry;
  },

  forward: () => {
    const { entries, index, pendingReplayKey, staleReplayKeys } = get();
    if (entries.length === 0 || index >= entries.length - 1) return null;
    const nextIndex = index + 1;
    const entry = entries[nextIndex];
    if (!entry) return null;
    const key = buildNavigationHistoryEntryKey(entry);
    const superseded =
      pendingReplayKey !== null && pendingReplayKey !== key
        ? [
            ...staleReplayKeys.filter((candidate) => candidate !== pendingReplayKey),
            pendingReplayKey,
          ]
        : staleReplayKeys;
    set({ index: nextIndex, pendingReplayKey: key, staleReplayKeys: superseded });
    return entry;
  },

  prune: (isAvailable) => {
    const { entries, index, pendingReplayKey, staleReplayKeys } = get();
    if (entries.length === 0) return;

    const kept: NavigationHistoryEntry[] = [];
    const keptIndexByEntryIndex = new Map<number, number>();
    for (const [entryIndex, entry] of entries.entries()) {
      if (!isAvailable(entry)) continue;
      keptIndexByEntryIndex.set(entryIndex, kept.length);
      kept.push(entry);
    }

    const { merged, keptIndexToMergedIndex } = mergeAdjacentEntries(kept);
    const keptIndex = resolveKeptIndex({ entries, index, keptIndexByEntryIndex });
    const nextIndex =
      keptIndex < 0
        ? -1
        : (keptIndexToMergedIndex.get(keptIndex) ?? Math.min(keptIndex, merged.length - 1));
    const mergedKeys = new Set(merged.map(buildNavigationHistoryEntryKey));
    const nextPendingReplayKey =
      pendingReplayKey !== null && mergedKeys.has(pendingReplayKey) ? pendingReplayKey : null;
    const nextStaleReplayKeys = staleReplayKeys.filter((key) => mergedKeys.has(key));

    const entriesUnchanged = merged.length === entries.length;
    const staleUnchanged =
      nextStaleReplayKeys.length === staleReplayKeys.length &&
      nextStaleReplayKeys.every((key, staleIndex) => key === staleReplayKeys[staleIndex]);
    if (
      entriesUnchanged &&
      nextIndex === index &&
      nextPendingReplayKey === pendingReplayKey &&
      staleUnchanged
    ) {
      return;
    }

    set({
      entries: merged,
      index: nextIndex,
      pendingReplayKey: nextPendingReplayKey,
      staleReplayKeys: nextStaleReplayKeys,
    });
  },

  clear: () => set({ entries: [], index: -1, pendingReplayKey: null, staleReplayKeys: [] }),
}));

export function useCanNavigateHistoryBack(): boolean {
  return useNavigationHistoryStore((state) => state.index > 0);
}

export function useCanNavigateHistoryForward(): boolean {
  return useNavigationHistoryStore((state) => state.index < state.entries.length - 1);
}

/**
 * A tab is replayable while its id still exists in the workspace layout and still holds the same
 * resource. Closed tabs, and tabs the user replaced in place, are dropped instead of opening a
 * terminal or browser tab that no longer has a process or webview.
 */
export function isNavigationHistoryEntryAvailable(entry: NavigationHistoryEntry): boolean {
  return resolveLiveTarget(entry) !== null;
}

function replayEntry(entry: NavigationHistoryEntry): boolean {
  const target = resolveLiveTarget(entry);
  if (!target) return false;
  navigateToWorkspace({
    serverId: entry.serverId,
    workspaceId: entry.workspaceId,
    target,
  });
  return true;
}

export function navigateHistoryBack(): boolean {
  const store = useNavigationHistoryStore.getState();
  store.prune(isNavigationHistoryEntryAvailable);
  const entry = store.back();
  if (!entry) return false;
  return replayEntry(entry);
}

export function navigateHistoryForward(): boolean {
  const store = useNavigationHistoryStore.getState();
  store.prune(isNavigationHistoryEntryAvailable);
  const entry = store.forward();
  if (!entry) return false;
  return replayEntry(entry);
}

let pruningStarted = false;

/**
 * Closed tabs must stop enabling Back/Forward immediately, not on the next press. Layout and
 * sheet reference changes are the only moments a tab can disappear, so pruning there keeps the
 * controls and the Command Center honest without polling.
 */
export function startNavigationHistoryPruning(): void {
  if (pruningStarted) return;
  pruningStarted = true;
  useWorkspaceLayoutStore.subscribe((state, previous) => {
    if (
      state.layoutByWorkspace === previous.layoutByWorkspace &&
      state.sheetsByWorkspace === previous.sheetsByWorkspace
    ) {
      return;
    }
    useNavigationHistoryStore.getState().prune(isNavigationHistoryEntryAvailable);
  });
}

startNavigationHistoryPruning();
