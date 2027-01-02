import type { ReactNode, RefObject } from "react";
import { View } from "react-native";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ShellLayoutProvider, type ShellIntent } from "@/shell-layout";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import type { StreamItem } from "@/types/stream";
import type { StreamRenderInput, StreamStrategy, StreamViewportHandle } from "./strategy";

export const NATIVE_VIEWPORT_SHELL_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  leadingPreferredWidth: 280,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
};

const FILL_STYLE = { flex: 1 };

async function loadNoHistory() {
  return true;
}

type MountedHistory = Pick<StreamRenderInput, "segments" | "boundary">;

const historyByRows = new WeakMap<StreamItem[], MountedHistory>();

/**
 * A timeline whose rows are all mounted history, with the boundary flags that say so. The same
 * rows give the same segments, as in the app, so a re-render alone does not look like new history.
 */
export function mountedHistory(rows: StreamItem[]): MountedHistory {
  let history = historyByRows.get(rows);
  if (!history) {
    history = {
      segments: { historyVirtualized: [], historyMounted: rows, liveHead: [] },
      boundary: { hasVirtualizedHistory: false, hasMountedHistory: true, hasLiveHead: false },
    };
    historyByRows.set(rows, history);
  }
  return history;
}

export function NativeViewportShell({ children }: { children: ReactNode }) {
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={NATIVE_VIEWPORT_SHELL_INTENT} reconcileOverlayStore={false}>
        <KeyboardShiftProvider>
          <MobilePanelsProvider>
            <RetainedPanelActivity active>{children}</RetainedPanelActivity>
          </MobilePanelsProvider>
        </KeyboardShiftProvider>
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

export function renderNativeViewport(options: {
  strategy: StreamStrategy;
  viewportRef: RefObject<StreamViewportHandle | null>;
  agentId: string;
  rows: StreamItem[];
  rowStyle: { height: number };
  rowTestIdPrefix?: string;
  suppressInitialHide?: boolean;
  onInitialHistoryVisibilityChange?: (visible: boolean) => void;
  onNearBottomChange?: (nearBottom: boolean) => void;
  onReadingPositionChange?: (rowId: string | null) => void;
  onRenderRow?: (item: StreamItem) => void;
  hasPendingJumpTarget?: boolean;
}) {
  const rowTestIdPrefix = options.rowTestIdPrefix ?? "native-row-";
  return options.strategy.render({
    agentId: options.agentId,
    ...mountedHistory(options.rows),
    renderers: {
      renderHistoryVirtualizedRow: () => null,
      renderHistoryMountedRow: (item) => {
        options.onRenderRow?.(item);
        return <View testID={`${rowTestIdPrefix}${item.id}`} style={options.rowStyle} />;
      },
      renderLiveHeadRow: (item) => (
        <View testID={`${rowTestIdPrefix}${item.id}`} style={options.rowStyle} />
      ),
      renderLiveAuxiliary: () => null,
    },
    listEmptyComponent: null,
    viewportRef: options.viewportRef,
    routeBottomAnchorRequest: null,
    isAuthoritativeHistoryReady: true,
    isInitialHistoryLoading: false,
    revealInitialHistory: true,
    suppressInitialHide: options.suppressInitialHide,
    onInitialHistoryVisibilityChange: options.onInitialHistoryVisibilityChange,
    onNearBottomChange: options.onNearBottomChange ?? (() => {}),
    onReadingPositionChange: options.onReadingPositionChange,
    onNearHistoryStart: loadNoHistory,
    isLoadingOlderHistory: false,
    hasOlderHistory: false,
    olderHistoryProgressKey: null,
    scrollEnabled: true,
    listStyle: FILL_STYLE,
    baseListContentContainerStyle: undefined,
    forwardListContentContainerStyle: undefined,
    contentMaxWidth: undefined,
    hasPendingJumpTarget: options.hasPendingJumpTarget,
  });
}
