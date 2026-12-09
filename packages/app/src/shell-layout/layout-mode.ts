import { Dimensions } from "react-native";
import { supportsDesktopPaneSplits } from "@/constants/layout";
import { isCompactViewportWidth } from "./viewport-model";

/**
 * How the app shell lays out a workspace: compact (one tab at a time, plus sheets), a single
 * wide pane (touch tablets, which cannot render splits), or split panes.
 */
export type WorkspaceLayoutMode = "compact" | "single-pane" | "split-panes";

export function resolveWorkspaceLayoutMode({
  canDockSidebars,
}: {
  canDockSidebars: boolean;
}): WorkspaceLayoutMode {
  if (!canDockSidebars) return "compact";
  return supportsDesktopPaneSplits() ? "split-panes" : "single-pane";
}

export function resolveInitialWorkspaceLayoutMode(): WorkspaceLayoutMode {
  const width = Dimensions.get("window").width;
  if (!Number.isFinite(width) || width <= 0) {
    return resolveWorkspaceLayoutMode({ canDockSidebars: true });
  }
  return resolveWorkspaceLayoutMode({ canDockSidebars: !isCompactViewportWidth(width) });
}
