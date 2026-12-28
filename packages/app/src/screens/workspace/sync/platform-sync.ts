import { useEffect } from "react";
import { BackHandler } from "react-native";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isNative, isWeb } from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import { usePanelStore } from "@/stores/panel-store";
import { getFocusedBrowserId, type WorkspaceLayout } from "@/stores/workspace-layout-store";
import { useIsExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import type { WorkspaceRef } from "@/workspace/ref";

/** Tells the desktop shell which browser tab of this workspace is focused. */
export function usePublishActiveBrowser(
  { serverId, workspaceId }: WorkspaceRef,
  workspaceLayout: WorkspaceLayout | null,
): void {
  const browserId = getFocusedBrowserId(workspaceLayout);
  useEffect(() => {
    if (!getIsElectron()) {
      return;
    }
    void getDesktopHost()?.browser?.setWorkspaceActiveBrowser?.({
      serverId,
      workspaceId,
      browserId,
    });
  }, [browserId, serverId, workspaceId]);
}

export function useDismissExplorerOnHardwareBack({ key }: WorkspaceRef, isFocused: boolean): void {
  const isCompact = useIsCompactFormFactor();
  const isExplorerOpen = useIsExplorerSidebarOpen({ isCompact, workspaceKey: key });
  const showMobileAgent = usePanelStore((state) => state.showMobileAgent);

  useEffect(() => {
    // Back dismisses the compact overlay only. On a wide native layout the
    // explorer is a tab, `showMobileAgent` has no rendered consumer, and
    // returning true would swallow Back with nothing to show for it.
    if (!isFocused || isWeb || !isCompact || !isExplorerOpen) {
      return;
    }

    const handler = BackHandler.addEventListener("hardwareBackPress", () => {
      showMobileAgent();
      return true;
    });

    return () => handler.remove();
  }, [isExplorerOpen, isCompact, isFocused, showMobileAgent]);
}

/** With no tab to name it, the focused workspace's window is titled "Workspace". */
export function useDefaultDocumentTitle(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || isNative || typeof document === "undefined") {
      return;
    }
    document.title = "Workspace";
  }, [enabled]);
}

/** A path still resolving when the user moves on must not open afterwards. */
export function useCancelPathOpenOnNavigation(
  opener: { cancel: () => void },
  input: { isFocused: boolean; activeTabId: string | null; workspaceKey: string },
): void {
  const { isFocused, activeTabId, workspaceKey } = input;
  useEffect(() => {
    if (!isFocused) opener.cancel();
    return () => opener.cancel();
  }, [opener, isFocused, activeTabId, workspaceKey]);
}
