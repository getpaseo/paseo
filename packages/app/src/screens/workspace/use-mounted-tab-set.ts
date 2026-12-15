import { useLayoutEffect, useMemo, useRef } from "react";

interface UseMountedTabSetInput {
  workspaceKey?: string;
  activeChat?: boolean;
  activeTabId: string | null;
  allTabIds: string[];
  cap: number;
  retainedTabIds?: Set<string>;
}

interface UseMountedTabSetResult {
  mountedTabIds: Set<string>;
  slotKeys: Map<string, number>;
}

interface DeriveMountedTabLruInput {
  activeTabId: string | null;
  availableTabIds: Set<string>;
  cap: number;
  previousLru: string[];
  retainedTabIds: Set<string>;
}

function deriveMountedTabLru(input: DeriveMountedTabLruInput): string[] {
  const { activeTabId, availableTabIds, cap, previousLru, retainedTabIds } = input;
  const maxSize = Math.max(1, cap);

  const next: string[] = [];
  if (activeTabId && availableTabIds.has(activeTabId)) {
    next.push(activeTabId);
  }

  for (const tabId of retainedTabIds) {
    if (tabId !== activeTabId && availableTabIds.has(tabId)) next.push(tabId);
  }

  for (const tabId of previousLru) {
    if (next.length >= maxSize) break;
    if (tabId !== activeTabId && !retainedTabIds.has(tabId) && availableTabIds.has(tabId)) {
      next.push(tabId);
    }
  }
  return next;
}

interface MountedTabs extends UseMountedTabSetResult {
  workspaceKey?: string;
  activeChatKey?: number;
  nextKey: number;
}

export function useMountedTabSet(input: UseMountedTabSetInput): UseMountedTabSetResult {
  const { activeTabId, allTabIds, cap, retainedTabIds, workspaceKey, activeChat } = input;
  const committed = useRef<MountedTabs | null>(null);
  const mounted = useMemo((): MountedTabs => {
    const previous = committed.current;
    const sameWorkspace = previous?.workspaceKey === workspaceKey;
    const mountedTabIds = new Set(
      deriveMountedTabLru({
        activeTabId,
        availableTabIds: new Set(allTabIds),
        cap,
        previousLru: sameWorkspace && previous ? [...previous.mountedTabIds] : [],
        retainedTabIds: retainedTabIds ?? new Set(),
      }),
    );

    // A tab owns its slot until eviction. Only a workspace change can
    // transfer the outgoing active chat's slot to a different tab.
    let nextKey = previous?.nextKey ?? 0;
    const slotKeys = new Map<string, number>();
    for (const id of mountedTabIds) {
      const transfer = activeChat && id === activeTabId ? previous?.activeChatKey : undefined;
      const key = sameWorkspace ? previous?.slotKeys.get(id) : transfer;
      slotKeys.set(id, key ?? nextKey++);
    }
    const activeChatKey = activeChat && activeTabId ? slotKeys.get(activeTabId) : undefined;
    return { workspaceKey, mountedTabIds, slotKeys, nextKey, activeChatKey };
  }, [activeTabId, allTabIds, cap, retainedTabIds, workspaceKey, activeChat]);
  useLayoutEffect(() => {
    committed.current = mounted;
  }, [mounted]);
  return mounted;
}
