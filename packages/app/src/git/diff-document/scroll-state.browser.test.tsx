import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MAX_REMEMBERED_DIFFS, useDiffScrollStateRef } from "./scroll-state";

function openDiff(tabId: string, diffKey = "all") {
  const { result, unmount } = renderHook(() => useDiffScrollStateRef({ tabId, diffKey }));
  const state = result.current.current;
  unmount();
  return state;
}

describe("useDiffScrollStateRef", () => {
  it("remembers a position per tab and diff after the tab unmounts", () => {
    openDiff("tab-a").verticalOffset = 120;
    openDiff("tab-b").verticalOffset = 40;

    expect(openDiff("tab-a").verticalOffset).toBe(120);
    expect(openDiff("tab-b").verticalOffset).toBe(40);
    expect(openDiff("tab-a", "commit").verticalOffset).toBe(0);
  });

  it("forgets the diffs opened longest ago", () => {
    openDiff("reopened").verticalOffset = 80;
    openDiff("forgotten").verticalOffset = 120;
    for (let index = 0; index < MAX_REMEMBERED_DIFFS - 2; index += 1) openDiff(`closed-${index}`);
    openDiff("reopened");
    openDiff("newest");

    expect(openDiff("reopened").verticalOffset).toBe(80);
    expect(openDiff("forgotten").verticalOffset).toBe(0);
  });
});
