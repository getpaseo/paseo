import type { KeyboardShortcutInput } from "./key-event";

export interface KeyboardInputEvent extends KeyboardShortcutInput {
  isComposing?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}
export interface OverlayEntry {
  manageFocus: boolean;
  getLayer(): number;
  getKeys(): readonly string[];
  onKeyDown(event: KeyboardInputEvent): boolean;
}
export function createOverlayRegistry() {
  const entries: OverlayEntry[] = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  /**
   * Active dispatch chain ordered from highest/newest overlay downward, stopping at the first
   * focus-managing overlay. Non-focus-managing overlays (such as HoverCard) get first refusal on
   * keys they handle (like Escape) and let unhandled keys fall through to lower active layers.
   */
  function getActiveChain(): OverlayEntry[] {
    if (entries.length === 0) return [];
    const ordered = entries
      .map((entry, index) => ({ entry, layer: entry.getLayer(), index }))
      .sort((a, b) => b.layer - a.layer || b.index - a.index);
    const chain: OverlayEntry[] = [];
    for (const item of ordered) {
      chain.push(item.entry);
      if (item.entry.manageFocus) break;
    }
    return chain;
  }
  function getTop(): OverlayEntry | undefined {
    return getActiveChain()[0];
  }
  return {
    getTop,
    getKeys(): readonly string[] {
      const chain = getActiveChain();
      if (chain.length === 0) return [];
      if (chain.length === 1) return chain[0].getKeys();
      const keys: string[] = [];
      const seen = new Set<string>();
      for (const entry of chain) {
        for (const key of entry.getKeys()) {
          if (seen.has(key)) continue;
          seen.add(key);
          keys.push(key);
        }
      }
      return keys;
    },
    hasActive: () => entries.length > 0,
    hasFocusManagingOverlay: () => entries.some((entry) => entry.manageFocus),
    /** Ignores the overlay that `layer` itself belongs to, and any beneath it. */
    hasFocusManagingOverlayAbove: (layer: number) =>
      entries.some((entry) => entry.manageFocus && entry.getLayer() > layer),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notifyKeysChanged(entry: OverlayEntry) {
      if (getActiveChain().includes(entry)) {
        notify();
      }
    },
    register(entry: OverlayEntry) {
      entries.push(entry);
      notify();
      return () => {
        const index = entries.indexOf(entry);
        if (index < 0) return;
        entries.splice(index, 1);
        notify();
      };
    },
    dispatch(event: KeyboardInputEvent): boolean {
      if (event.isComposing || event.key === "Process") return false;
      for (const entry of getActiveChain()) {
        if (entry.onKeyDown(event)) {
          event.stopPropagation();
          return true;
        }
      }
      return false;
    },
  };
}
export const overlays = createOverlayRegistry();
