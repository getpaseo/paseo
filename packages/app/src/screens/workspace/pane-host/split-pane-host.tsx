import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { SplitDropZone } from "@/components/split-drop-zone";
import { shouldFocusPaneFromEventTarget } from "@/components/split-layout-pane-focus";
import { WorkspacePaneSurface } from "@/components/workspace-pane-surface";
import { useWorkspaceTabDrag } from "@/components/workspace-tab-drag-context";
import { isNative } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  AdaptiveWorkspaceChrome,
  type WorkspaceCompactHeaderTabs,
} from "@/screens/workspace/adaptive-workspace-chrome";
import { useWorkspaceNewTabKeyboardAction, WorkspaceTabs } from "@/screens/workspace/tabs";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import {
  findPaneById,
  selectPaneTabs,
  useWorkspaceLayoutStore,
  type SplitPane,
} from "@/stores/workspace-layout-store";
import { recordRenderProfileReasons, RenderProfile } from "@/utils/render-profiler";
import { WindowChromeRegion, WindowChromeSafeArea } from "@/utils/desktop-window";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { WorkspacePanelHost } from "./mounted-panels";

export interface SplitPaneHostProps {
  paneId: string;
  isWorkspaceFocused: boolean;
  focusModeEnabled: boolean;
  compact: boolean;
  hideCompactHeader: boolean;
  /**
   * One presented pane draws the workspace header itself and may merge its tabs into the compact
   * header. Split panes share one header above them and always show their tab rails.
   */
  ownsWorkspaceHeader: boolean;
  /** The full workspace header: title, project row and workspace actions. */
  renderMainHeader?: () => ReactNode;
  /**
   * The compact workspace header. With one presented pane it carries that pane's tab switcher in
   * place of its tab rail; above a split it carries workspace controls only.
   */
  renderCompactHeader: (paneTabs: WorkspaceCompactHeaderTabs | null) => ReactNode;
  /** The exact width of the pane. */
  availableWidth: number;
  maximized: boolean;
  canMaximize: boolean;
  onToggleMaximized: (paneId: string) => void;
}

/** The pane's own slice of the layout, so the host ignores writes to other panes. */
function useSplitPaneState(paneId: string) {
  const { key } = useWorkspaceRef();
  const pane = useWorkspaceLayoutStore((state) => {
    const layout = state.layoutByWorkspace[key];
    return layout ? findPaneById(layout.root, paneId) : null;
  });
  const tabs = useWorkspaceLayoutStore((state) => selectPaneTabs(state, key, paneId));
  return useMemo(() => {
    // A layout with no main pane is drawn as one empty pane that the store does not hold.
    const shownPane: SplitPane = pane ?? { id: paneId, tabIds: [], focusedTabId: null };
    return deriveWorkspacePaneState({ pane: shownPane, tabs });
  }, [pane, paneId, tabs]);
}

export function SplitPaneHost({
  paneId,
  isWorkspaceFocused,
  focusModeEnabled,
  compact,
  hideCompactHeader,
  ownsWorkspaceHeader,
  renderMainHeader,
  renderCompactHeader,
  availableWidth,
  maximized,
  canMaximize,
  onToggleMaximized,
}: SplitPaneHostProps) {
  recordRenderProfileReasons(`SplitPaneView:${paneId}`, ["render"]);
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const isFocused = useWorkspaceLayoutStore(
    (state) => state.layoutByWorkspace[workspace.key]?.focusedPaneId === paneId,
  );
  const { activeDragTabId, dropPreview, tabDropPreview } = useWorkspaceTabDrag();
  const paneRef = useRef<View | null>(null);
  const stableOnFocusPane = useStableEvent(commands.panes.focus);
  const paneState = useSplitPaneState(paneId);
  const paneTabs = useMemo(() => paneState.tabs.map((tab) => tab.descriptor), [paneState.tabs]);
  const activeTabDescriptor = paneState.activeTab?.descriptor ?? null;
  useEffect(() => {
    if (isNative) {
      return () => {};
    }

    const rawRef: unknown = paneRef.current;
    if (!(rawRef instanceof HTMLElement)) {
      return () => {};
    }
    const paneElement = rawRef;

    const handlePanePointerDown = (event: PointerEvent) => {
      if (!shouldFocusPaneFromEventTarget(event.target)) {
        return;
      }
      stableOnFocusPane(paneId);
    };

    const handlePaneFocusIn = (event: FocusEvent) => {
      if (!shouldFocusPaneFromEventTarget(event.target)) {
        return;
      }
      stableOnFocusPane(paneId);
    };

    paneElement.addEventListener("pointerdown", handlePanePointerDown, true);
    paneElement.addEventListener("focusin", handlePaneFocusIn, true);

    return () => {
      paneElement.removeEventListener("pointerdown", handlePanePointerDown, true);
      paneElement.removeEventListener("focusin", handlePaneFocusIn, true);
    };
  }, [stableOnFocusPane, paneId]);

  const handleCloseTabsToLeft = useCallback(
    (tabId: string) => commands.tabs.closeToLeft(tabId, paneId),
    [commands, paneId],
  );
  const handleCloseTabsToRight = useCallback(
    (tabId: string) => commands.tabs.closeToRight(tabId, paneId),
    [commands, paneId],
  );
  const handleCloseOtherTabs = useCallback(
    (tabId: string) => commands.tabs.closeOthers(tabId, paneId),
    [commands, paneId],
  );
  const handleSplitRight = useCallback(
    () => commands.panes.splitEmpty({ targetPaneId: paneId, position: "right" }),
    [commands, paneId],
  );
  const handleSplitDown = useCallback(
    () => commands.panes.splitEmpty({ targetPaneId: paneId, position: "bottom" }),
    [commands, paneId],
  );
  const handleToggleMaximized = useCallback(
    () => onToggleMaximized(paneId),
    [onToggleMaximized, paneId],
  );
  const compactHeaderActions = useMemo(
    () => ({
      ...(compact
        ? {}
        : {
            pane: {
              id: paneId,
              splitRight: focusModeEnabled ? undefined : handleSplitRight,
              splitDown: focusModeEnabled ? undefined : handleSplitDown,
              toggleMaximized: canMaximize && !focusModeEnabled ? handleToggleMaximized : undefined,
              maximized,
            },
          }),
      closeAbove: handleCloseTabsToLeft,
      closeBelow: handleCloseTabsToRight,
      closeOthers: handleCloseOtherTabs,
    }),
    [
      compact,
      paneId,
      focusModeEnabled,
      handleSplitRight,
      handleSplitDown,
      canMaximize,
      handleToggleMaximized,
      maximized,
      handleCloseTabsToLeft,
      handleCloseTabsToRight,
      handleCloseOtherTabs,
    ],
  );
  const createNewTab = useCallback(() => {
    commands.tabs.openNewTab({ paneId });
  }, [commands, paneId]);
  useWorkspaceNewTabKeyboardAction({
    ownsKeyboardShortcuts: isFocused && isWorkspaceFocused,
    createNewTab,
  });
  const compactHeader = useMemo(
    () =>
      ownsWorkspaceHeader
        ? renderCompactHeader({
            tabs: paneTabs,
            activeTabKey: activeTabDescriptor?.key ?? "",
            actions: compactHeaderActions,
          })
        : null,
    [
      ownsWorkspaceHeader,
      renderCompactHeader,
      paneTabs,
      activeTabDescriptor?.key,
      compactHeaderActions,
    ],
  );
  return (
    <RenderProfile id={`SplitPaneView:${paneId}`}>
      <WorkspacePaneSurface ref={paneRef} collapsable={false} testID={`workspace-pane-${paneId}`}>
        {compact && hideCompactHeader ? null : (
          <AdaptiveWorkspaceChrome compactHeader={compactHeader}>
            {ownsWorkspaceHeader ? renderMainHeader?.() : null}
            <WindowChromeRegion corners={focusModeEnabled ? "both" : "none"}>
              <TitlebarDragSurface style={styles.paneTabsDragSurface}>
                <WindowChromeSafeArea placement="inline" style={styles.paneTabs}>
                  <WorkspaceTabs
                    paneId={paneId}
                    isFocused={isFocused && isWorkspaceFocused}
                    tabs={paneTabs}
                    activeTabId={activeTabDescriptor?.tabId ?? null}
                    externalDndContext
                    activeDragTabId={activeDragTabId}
                    tabDropPreviewIndex={
                      tabDropPreview?.paneId === paneId ? tabDropPreview.indicatorIndex : null
                    }
                    showPaneSplitActions={!focusModeEnabled}
                    showPaneMaximizeAction={canMaximize && !focusModeEnabled}
                    paneMaximized={maximized}
                    onTogglePaneMaximized={handleToggleMaximized}
                    onSplitRight={handleSplitRight}
                    onSplitDown={handleSplitDown}
                    focusModeEnabled={focusModeEnabled}
                    availableWidth={availableWidth}
                  />
                </WindowChromeSafeArea>
              </TitlebarDragSurface>
            </WindowChromeRegion>
          </AdaptiveWorkspaceChrome>
        )}

        <View style={styles.paneContent}>
          <WorkspacePanelHost
            paneId={paneId}
            tabs={paneTabs}
            activeTabId={activeTabDescriptor?.tabId ?? null}
            workspace={workspace}
            isWorkspaceFocused={isWorkspaceFocused}
            isPaneFocused={isFocused}
            onFocusPane={stableOnFocusPane}
            host="main"
          />
          <SplitDropZone paneId={paneId} active={activeDragTabId !== null} preview={dropPreview} />
        </View>
      </WorkspacePaneSurface>
    </RenderProfile>
  );
}

const styles = StyleSheet.create(() => ({
  paneTabsDragSurface: {
    position: "relative",
    minWidth: 0,
  },
  paneTabs: {
    position: "relative",
    minWidth: 0,
  },
  paneContent: {
    position: "relative",
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
}));
