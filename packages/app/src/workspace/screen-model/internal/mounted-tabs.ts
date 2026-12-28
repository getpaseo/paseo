/** What one pane host shows, and how many of its panels may stay mounted. */
export interface MountedTabsInput {
  /** The host's tabs, in tab order. */
  readonly tabIds: readonly string[];
  readonly activeTabId: string | null;
  /** Tabs that stay mounted even beyond `cap`, such as ones with unsaved changes. */
  readonly retainedTabIds: ReadonlySet<string>;
  readonly cap: number;
}

/** The panels one host keeps mounted. The least recently active tab is evicted first. */
export interface MountedTabSet {
  /**
   * The tabs to mount, in tab order so retained siblings never move. Changes nothing, so it is
   * safe during render.
   */
  select(input: MountedTabsInput): readonly string[];
  /** Records that the selection for `input` reached the screen. Later selections evict from it. */
  commit(input: MountedTabsInput): void;
}

/** Panel retention for the pane hosts of one workspace. */
export interface MountedTabs {
  /**
   * Each mounted host opens its own set and keeps it while it lives. A host that mounts again has
   * no panels mounted, so it starts over.
   */
  open(): MountedTabSet;
}

export interface MountedTabsOwner extends MountedTabs {
  /** Forgets every set's history. Later commits do nothing. */
  dispose(): void;
}

/** The tabs to keep, most recently active first. */
function orderByRecency(input: MountedTabsInput, previous: readonly string[]): string[] {
  const { tabIds, activeTabId, retainedTabIds, cap } = input;
  const available = new Set(tabIds);
  const maxSize = Math.max(1, cap);
  const next = new Set<string>();
  const add = (tabId: string | null): void => {
    if (tabId && available.has(tabId)) {
      next.add(tabId);
    }
  };

  add(activeTabId);
  for (const tabId of retainedTabIds) {
    add(tabId);
  }
  for (const tabId of previous) {
    if (next.size >= maxSize) {
      break;
    }
    add(tabId);
  }
  return Array.from(next);
}

export function createMountedTabs(): MountedTabsOwner {
  let isDisposed = false;
  return {
    open() {
      let committed: readonly string[] = [];
      return {
        select(input) {
          const mounted = new Set(orderByRecency(input, isDisposed ? [] : committed));
          return input.tabIds.filter((tabId) => mounted.has(tabId));
        },
        commit(input) {
          if (!isDisposed) {
            committed = orderByRecency(input, committed);
          }
        },
      };
    },
    dispose() {
      isDisposed = true;
    },
  };
}
