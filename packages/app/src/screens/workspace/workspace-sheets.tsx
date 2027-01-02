import { useIsFocused } from "expo-router/react-navigation";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  FULL_SHEET_SNAP_POINTS,
  SheetBackground,
  SheetHandle,
} from "@/components/adaptive-modal-sheet";
import {
  IsolatedBottomSheetModal,
  type IsolatedBottomSheetModalRef,
} from "@/components/ui/isolated-bottom-sheet-modal";
import { systemBackPress } from "@/components/ui/system-back-press";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import { useBlockMobilePanelOpenGestures } from "@/mobile-panels/provider";
import {
  SheetPane,
  useSheetPaneBridge,
  useSheetPaneHost,
  useSheetPaneHostIfAny,
} from "@/screens/workspace/sheet-pane";
import { useTabPanelRevision } from "@/screens/workspace/workspace-pane-content";
import { useWorkspaceLayoutStore, type SheetTab } from "@/stores/workspace-layout-store";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";

const NO_SHEETS: readonly SheetTab[] = [];

interface SheetTabSheetProps {
  sheet: SheetTab;
  /** Only the top sheet answers Android Back; the ones below wait their turn. */
  isTop: boolean;
  /** Runs the guarded close and resolves to whether the tab is still open. */
  onClose: (tabId: string) => Promise<boolean>;
}

/**
 * The workspace's sheet tabs, one sheet each, on the app-wide sheet stack. Their environment
 * crosses into the app overlay host so compact sheets cover both sidebars, and a sheet opened
 * from another one lands on top of it and uncovers it on close. Only compact layouts have sheet
 * tabs to show.
 */
export const WorkspaceSheets = memo(function WorkspaceSheets() {
  const isCompact = useIsCompactFormFactor();
  const host = useSheetPaneHostIfAny();
  return isCompact && host ? <SheetStack /> : null;
});

function SheetStack() {
  const { key: workspaceKey } = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const sheets = useWorkspaceLayoutStore(
    (state) => state.sheetsByWorkspace[workspaceKey] ?? NO_SHEETS,
  );
  const handleClose = useCallback(
    async (tabId: string) => {
      await commands.tabs.close(tabId);
      // A declined unsaved-changes prompt leaves the tab in its sheet.
      const open = useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspaceKey];
      return open?.some((sheet) => sheet.tab.tabId === tabId) ?? false;
    },
    [commands, workspaceKey],
  );
  return (
    <>
      {sheets.map((sheet, index) => (
        <SheetTabSheet
          // Keyed by tab id and kind, so the registration and its descriptor hook stay fixed.
          key={`${sheet.tab.tabId}:${sheet.tab.target.kind}`}
          sheet={sheet}
          isTop={index === sheets.length - 1}
          onClose={handleClose}
        />
      ))}
    </>
  );
}

/**
 * Hidden workspaces stay mounted in the deck and under Settings, and the sheet stack is app-wide.
 * So a sheet waits until its workspace has been on screen, and stays presented from then on.
 */
function SheetTabSheet(props: SheetTabSheetProps) {
  const isScreenFocused = useIsFocused();
  const { isWorkspaceFocused } = useSheetPaneHost();
  const isOnScreen = isWorkspaceFocused && isScreenFocused;
  const [hasBeenOnScreen, setHasBeenOnScreen] = useState(isOnScreen);
  if (isOnScreen && !hasBeenOnScreen) setHasBeenOnScreen(true);
  return hasBeenOnScreen ? <PresentedSheetTab {...props} isOnScreen={isOnScreen} /> : null;
}

function PresentedSheetTab({
  sheet,
  isTop,
  isOnScreen,
  onClose,
}: SheetTabSheetProps & { isOnScreen: boolean }) {
  const { tab } = sheet;
  const panelRevision = useTabPanelRevision(useWorkspaceRef().key, tab.tabId);
  const sheetRef = useRef<IsolatedBottomSheetModalRef>(null);
  const contextBridge = useSheetPaneBridge();

  // It presents on mount and lives as long as its store entry: unmounting takes it off the
  // stack, which uncovers the sheet below. Gorhom slides an unmounting sheet down and still
  // reports that as `onChange(-1)`, which must not read as the user closing it: the store already
  // moved on, and the same tab id may now be a pane tab (Open as tab).
  const unmounted = useRef(false);
  useEffect(() => {
    sheetRef.current?.present();
    return () => {
      unmounted.current = true;
    };
  }, []);

  // Every close path (drag, backdrop, Close, Back) slides the sheet down first; the owner then runs
  // the one guarded close. The sheet keeps its content through the close, so a declined
  // unsaved-changes prompt only has to bring it back up.
  //
  // Both signals feed that one attempt. `onChange(-1)` covers the ordinary case; `onClosed` covers
  // a close whose end index Gorhom's bookkeeping already held, which it therefore never reports as
  // a change (an interrupted mount animation leaves it at -1).
  const closeRequested = useRef(false);
  const requestClose = useCallback(() => {
    if (unmounted.current || closeRequested.current) return;
    closeRequested.current = true;
    void onClose(tab.tabId).then((stillOpen) => {
      if (stillOpen) {
        closeRequested.current = false;
        sheetRef.current?.snapToIndex(0);
      }
      return stillOpen;
    });
  }, [onClose, tab.tabId]);
  const handleChange = useCallback(
    (index: number) => {
      if (index !== -1) {
        closeRequested.current = false;
        return;
      }
      requestClose();
    },
    [requestClose],
  );
  const close = useCallback(() => sheetRef.current?.close(), []);
  const isActiveSheet = isTop && isOnScreen;
  useBlockMobilePanelOpenGestures(isNative && isActiveSheet);
  useEffect(() => {
    if (!isActiveSheet) return;
    return systemBackPress.subscribe(() => {
      close();
      return true;
    });
  }, [close, isActiveSheet]);

  return (
    <IsolatedBottomSheetModal
      ref={sheetRef}
      contextBridge={contextBridge}
      snapPoints={FULL_SHEET_SNAP_POINTS}
      enableDynamicSizing={false}
      enablePanDownToClose
      // The pane scrolls on its own; the sheet drags from its handle and header.
      enableContentPanningGesture={false}
      enableDismissOnClose={false}
      backgroundComponent={SheetBackground}
      handleComponent={SheetHandle}
      backdropOpacity={0.45}
      onChange={handleChange}
      onClosed={requestClose}
      accessible={false}
    >
      <SheetPane sheet={sheet} panelRevision={panelRevision} onClose={close} isTop={isTop} />
    </IsolatedBottomSheetModal>
  );
}
