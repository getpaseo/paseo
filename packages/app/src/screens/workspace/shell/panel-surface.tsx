import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SheetHostScope } from "@/components/ui/isolated-bottom-sheet-modal";
import { WorkspaceComposerEditingSessionsProvider } from "@/composer/editing-session";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useWorkspaceLayoutStore, type SheetTab } from "@/stores/workspace-layout-store";
import { useWorkspaceRef } from "@/workspace/context";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import type { WorkspaceTab } from "@/workspace-tabs/model";

const NO_SHEETS: readonly SheetTab[] = [];

/** What every panel of the workspace shares, around the row the panels sit in. */
export function WorkspacePanelSurface({
  launcher,
  uiTabs,
  children,
}: {
  launcher: NewTabLauncher;
  uiTabs: readonly WorkspaceTab[];
  children: ReactNode;
}) {
  const { key: workspaceKey } = useWorkspaceRef();
  const isCompact = useIsCompactFormFactor();
  const sheets = useWorkspaceLayoutStore(
    (state) => state.sheetsByWorkspace[workspaceKey] ?? NO_SHEETS,
  );
  // Editing sessions live as long as their tab, in a pane or in a sheet.
  const tabIds = useMemo(
    () => [...uiTabs.map((tab) => tab.tabId), ...sheets.map((sheet) => sheet.tab.tabId)],
    [uiTabs, sheets],
  );
  return (
    <WorkspaceComposerEditingSessionsProvider workspaceKey={workspaceKey} tabIds={tabIds}>
      <NewTabLauncherProvider value={launcher}>
        <SheetHostScope enabled={!isCompact}>
          <View style={styles.threePaneRow}>{children}</View>
        </SheetHostScope>
      </NewTabLauncherProvider>
    </WorkspaceComposerEditingSessionsProvider>
  );
}

const styles = StyleSheet.create({
  threePaneRow: {
    // Keep the Explorer overlay below the workspace sheet host on web as well as native.
    zIndex: 0,
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    alignItems: "stretch",
  },
});
