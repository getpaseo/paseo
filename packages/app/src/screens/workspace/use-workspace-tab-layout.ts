import { useMemo } from "react";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import {
  computeWorkspaceTabLayout,
  resolveWorkspaceTabLayoutViewportWidth,
  type WorkspaceTabLayoutMetrics,
  type WorkspaceTabLayoutResult,
} from "@/screens/workspace/workspace-tab-layout";

interface UseWorkspaceTabLayoutInput {
  tabLabelWidths: number[];
  viewportWidthOverride?: number | null;
  metrics: WorkspaceTabLayoutMetrics;
  compact: boolean;
}

interface UseWorkspaceTabLayoutResult {
  layout: WorkspaceTabLayoutResult;
}

export function useWorkspaceTabLayout(
  input: UseWorkspaceTabLayoutInput,
): UseWorkspaceTabLayoutResult {
  const { width: viewportWidth } = useViewportSnapshot();
  const resolvedViewportWidth = resolveWorkspaceTabLayoutViewportWidth(
    typeof input.viewportWidthOverride === "number" && input.viewportWidthOverride > 0
      ? input.viewportWidthOverride
      : viewportWidth,
    input.tabLabelWidths.length,
    input.metrics,
    input.compact,
  );

  const layout = useMemo(
    () =>
      computeWorkspaceTabLayout({
        viewportWidth: resolvedViewportWidth,
        tabLabelWidths: input.tabLabelWidths,
        metrics: input.metrics,
        compact: input.compact,
      }),
    [input.compact, input.metrics, input.tabLabelWidths, resolvedViewportWidth],
  );

  return {
    layout,
  };
}
