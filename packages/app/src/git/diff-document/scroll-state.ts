import { useMemo } from "react";
import type { DiffScrollState } from "./types";

// A phone unmounts a workspace's tabs, and the model behind them, when another workspace takes the
// screen. Positions stay in memory here so a tab returns to where it was left.
const statesByTab = new Map<string, DiffScrollState>();

/** The scroll position of `tabId` in one diff. `diffKey` names the diff: a comparison or a commit. */
export function useDiffScrollStateRef({ tabId, diffKey }: { tabId: string; diffKey: string }): {
  current: DiffScrollState;
} {
  const key = JSON.stringify([tabId, diffKey]);
  return useMemo(
    () => ({
      get current() {
        let state = statesByTab.get(key);
        if (!state) {
          state = { verticalOffset: 0, horizontalOffsets: {} };
          statesByTab.set(key, state);
        }
        return state;
      },
      set current(state: DiffScrollState) {
        statesByTab.set(key, state);
      },
    }),
    [key],
  );
}

export function resetDiffScrollStates(): void {
  statesByTab.clear();
}
