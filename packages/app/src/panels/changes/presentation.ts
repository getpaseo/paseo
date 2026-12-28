import { opensSupportingViewsInWorkspace } from "@/constants/presentation";

export function supportingViewsBelongInExplorer(input: {
  isCompact: boolean;
  opensSupportingViewsInWorkspace?: boolean;
}): boolean {
  return (
    input.isCompact || !(input.opensSupportingViewsInWorkspace ?? opensSupportingViewsInWorkspace)
  );
}

export function resolveChangesPresentation(input: {
  isTree: boolean;
  inlineDiff: boolean;
  isCompact: boolean;
  opensSupportingViewsInWorkspace: boolean;
}): "tree" | "diff" | "combined" {
  if (!input.isTree) return "diff";
  return supportingViewsBelongInExplorer(input) || input.inlineDiff ? "combined" : "tree";
}
