import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { WorkspacePaneSurface } from "@/components/workspace-pane-surface";
import { StreamTopOverlayProvider } from "@/agent-stream/top-overlay";
import { FloatingHeaderLayout } from "@/components/floating-header";
import { WorkspaceTabMeasurementScope } from "@/screens/workspace/workspace-desktop-tabs-row";
import { WindowChromeRegion, type WindowChromeCorners } from "@/utils/desktop-window";

export interface WorkspaceCenterColumnProps {
  /** Top chrome corners owned by the center column (e.g. `"top-left"` when Explorer is docked). */
  corners: WindowChromeCorners;
  /** Header rendered above or floated over the workspace body, or `null` when panes own headers. */
  header: ReactNode;
  /** True only when the compact header floats over a conversation stream on native. */
  floating: boolean;
  /** Deterministic Frame-1 header height from `ShellLayout.center.chrome.headerHeight`. */
  headerHeight?: number;
  /** Optional compact sheet stack mounted beside the content host without changing body ancestry. */
  sheets?: ReactNode;
  /**
   * True when no split container paints the pane page, so the column paints it. Tab chips in the
   * header assume that page behind them.
   */
  shouldPaintPaneSurface: boolean;
  /** Persistent workspace body (chat timeline, composer, terminal, or split container). */
  children: ReactNode;
}

/**
 * Single stable mount topology for the workspace center column across floating, compact, and full
 * chrome transitions so crossing 600pt or rotating 1280 <-> 800pt never unmounts the workspace body.
 * Also hosts the persistent `WorkspaceTabMeasurementScope` so measured tab chip widths stay cached
 * across compact/full header transitions (Frame-1 tab chips).
 */
export function WorkspaceCenterColumn({
  corners,
  header,
  floating,
  headerHeight,
  sheets,
  shouldPaintPaneSurface,
  children,
}: WorkspaceCenterColumnProps) {
  return (
    <WorkspaceTabMeasurementScope>
      <WindowChromeRegion corners={corners}>
        <WorkspacePaneSurface painted={shouldPaintPaneSurface} style={styles.centerColumn}>
          <FloatingHeaderLayout header={header} floating={floating} headerHeight={headerHeight}>
            {(topOverlayInset) => (
              <StreamTopOverlayProvider value={topOverlayInset}>
                <View style={styles.centerContent}>
                  <View style={styles.content}>{children}</View>
                </View>
              </StreamTopOverlayProvider>
            )}
          </FloatingHeaderLayout>
          {sheets ?? null}
        </WorkspacePaneSurface>
      </WindowChromeRegion>
    </WorkspaceTabMeasurementScope>
  );
}

const styles = StyleSheet.create({
  centerColumn: {
    flex: 1,
    minHeight: 0,
  },
  centerContent: {
    flex: 1,
    minHeight: 0,
  },
  content: {
    flex: 1,
    minHeight: 0,
  },
});
