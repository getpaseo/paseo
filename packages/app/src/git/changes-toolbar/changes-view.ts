/** `tree` lists files only, `combined` lists files with their diffs, `diff` is a Diff tab. */
export type ChangesPresentation = "combined" | "tree" | "diff";

export interface DiffDisplayOptions {
  collapse: {
    allFilesCollapsed: boolean;
    onCollapseAll: () => void;
    onExpandAll: () => void;
  } | null;
  layout: {
    value: "unified" | "split";
    onToggle: () => void;
  } | null;
  hideWhitespace: boolean;
  wrapLines: boolean;
  onToggleHideWhitespace: () => void;
  onToggleWrapLines: () => void;
}

export interface RefreshAction {
  isRefreshing: boolean;
  onRefresh: () => void;
}

/** What the Changes panel can show and change, given where it is and how much room it has. */
export interface ChangesPanelView {
  kind: "tree" | "combined";
  /** Null where no diff is on screen to change. */
  diffOptions: DiffDisplayOptions | null;
  /** Null where there is no room beside the panel to move the diff to. */
  diffPlacement: {
    inline: boolean;
    onToggleInline: () => void;
    onOpenTab: () => void;
  } | null;
  treeToggle: { visible: boolean; onToggle: () => void } | null;
  refresh: RefreshAction | null;
}

export interface DiffTabView {
  kind: "diff-tab";
  diffOptions: DiffDisplayOptions;
  refresh: RefreshAction | null;
}

export type ChangesView = ChangesPanelView | DiffTabView;

export function buildChangesView(input: {
  presentation: ChangesPresentation;
  compact: boolean;
  hasChanges: boolean;
  canUseSplitLayout: boolean;
  refreshSupported: boolean;
  isRefreshing: boolean;
  layout: "unified" | "split";
  hideWhitespace: boolean;
  wrapLines: boolean;
  treeVisible: boolean;
  inlineDiff: boolean;
  allFilesCollapsed: boolean;
  onOpenDiffTab: () => void;
  onToggleInlineDiff: () => void;
  onRefresh: () => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  onToggleLayout: () => void;
  onToggleHideWhitespace: () => void;
  onToggleWrapLines: () => void;
  onToggleTree: () => void;
}): ChangesView {
  const refresh = input.refreshSupported
    ? { isRefreshing: input.isRefreshing, onRefresh: input.onRefresh }
    : null;
  const diffPlacement = input.compact
    ? null
    : {
        inline: input.inlineDiff,
        onToggleInline: input.onToggleInlineDiff,
        onOpenTab: input.onOpenDiffTab,
      };
  if (input.presentation === "tree") {
    return { kind: "tree", diffOptions: null, diffPlacement, treeToggle: null, refresh };
  }
  const diffOptions: DiffDisplayOptions = {
    collapse: input.hasChanges
      ? {
          allFilesCollapsed: input.allFilesCollapsed,
          onCollapseAll: input.onCollapseAll,
          onExpandAll: input.onExpandAll,
        }
      : null,
    layout: input.canUseSplitLayout
      ? { value: input.layout, onToggle: input.onToggleLayout }
      : null,
    hideWhitespace: input.hideWhitespace,
    wrapLines: input.wrapLines,
    onToggleHideWhitespace: input.onToggleHideWhitespace,
    onToggleWrapLines: input.onToggleWrapLines,
  };
  if (input.presentation === "diff") {
    return { kind: "diff-tab", diffOptions, refresh };
  }
  return {
    kind: "combined",
    diffOptions,
    diffPlacement,
    treeToggle:
      !input.compact && input.hasChanges
        ? { visible: input.treeVisible, onToggle: input.onToggleTree }
        : null,
    refresh,
  };
}
