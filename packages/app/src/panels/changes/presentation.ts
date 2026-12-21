export function resolveChangesPresentation(input: {
  isTree: boolean;
  inlineDiff: boolean;
  isCompact: boolean;
  opensSupportingViewsInWorkspace: boolean;
}): "tree" | "diff" | "combined" {
  if (!input.isTree) return "diff";
  return input.isCompact || !input.opensSupportingViewsInWorkspace || input.inlineDiff
    ? "combined"
    : "tree";
}
