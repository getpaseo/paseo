import type { SortOption } from "@/stores/panel-store";

export interface FileExplorerToolbarProps {
  sort: SortOption;
  onSelectSort: (sort: SortOption) => void;
  sortLabels: Record<SortOption, string>;
  showHiddenFiles: boolean;
  refreshing: boolean;
  onToggleHidden: () => void;
  onRefresh: () => void;
  onNewFile?: () => void;
  onNewFolder?: () => void;
}

// Other platforms retain the existing cycle-sort control and pane toolbar.
export function FileExplorerToolbar(_props: FileExplorerToolbarProps) {
  return null;
}
