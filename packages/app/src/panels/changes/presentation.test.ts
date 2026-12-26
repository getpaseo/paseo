import { expect, it } from "vitest";
import { resolveChangesPresentation } from "./presentation";

it.each([
  [true, true, false, "combined"],
  [true, true, true, "combined"],
  [true, false, false, "combined"],
  [false, false, false, "combined"],
  [false, false, true, "combined"],
  [false, true, false, "tree"],
  [false, true, true, "combined"],
] as const)(
  "Changes compact=%s workspaceViews=%s inline=%s renders %s",
  (isCompact, opensSupportingViewsInWorkspace, inlineDiff, expected) => {
    expect(
      resolveChangesPresentation({
        isTree: true,
        isCompact,
        opensSupportingViewsInWorkspace,
        inlineDiff,
      }),
    ).toBe(expected);
    expect(
      resolveChangesPresentation({
        isTree: false,
        isCompact,
        opensSupportingViewsInWorkspace,
        inlineDiff,
      }),
    ).toBe("diff");
  },
);
