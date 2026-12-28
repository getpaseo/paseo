import { useMemo } from "react";
import { LRUCache } from "@/utils/lru-cache";
import type { DiffScrollState } from "./types";

export const MAX_REMEMBERED_DIFFS = 100;

// A phone unmounts a workspace's tabs, and the model behind them, when another workspace takes the
// screen. Positions stay in memory here so a tab returns to where it was left.
const rememberedDiffs = new LRUCache<string, DiffScrollState>(MAX_REMEMBERED_DIFFS);

/** The scroll position of `tabId` in one diff. `diffKey` names the diff: a comparison or a commit. */
export function useDiffScrollStateRef({ tabId, diffKey }: { tabId: string; diffKey: string }): {
  current: DiffScrollState;
} {
  const key = JSON.stringify([tabId, diffKey]);
  return useMemo(() => {
    const remembered = rememberedDiffs.get(key);
    if (remembered) return { current: remembered };
    const current: DiffScrollState = { verticalOffset: 0, horizontalOffsets: {} };
    rememberedDiffs.set(key, current);
    return { current };
  }, [key]);
}
