import { createContext, useCallback, useContext, useMemo, type ComponentType } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import Maximize2 from "lucide-react-native/icons/maximize-2";
import {
  SheetBottomInset,
  SheetDragArea,
  SheetHeaderIconButton,
  SheetHeaderMenuButton,
  SheetHeaderView,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import type { PanelIconProps } from "@/panels/panel-registry";
import { getPanelRegistration } from "@/panels/panel-registry";
import { usePanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { useViewedAgent } from "@/timeline/use-viewed-agent";
import { useWorkspaceDirectory } from "@/stores/session-store-hooks";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { WorkspacePaneContent } from "@/screens/workspace/workspace-pane-content";
import { useWorkspaceLayoutStore, type SheetTab } from "@/stores/workspace-layout-store";
import { useWorkspaceFileActions, WorkspaceFileActionItems } from "@/workspace/file-actions";
import { useWorkspaceRef } from "@/workspace/context";
import { workspaceTabTargetsEqual } from "@/workspace-tabs/identity";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { useSheetPaneHost } from "./host";

function PanelIcon({
  icon: Icon,
  size,
  color,
}: { icon: ComponentType<PanelIconProps> } & PanelIconProps) {
  return <Icon size={size} color={color} />;
}

const ThemedPanelIcon = withUnistyles(PanelIcon, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

export interface SheetPaneProps {
  sheet: SheetTab;
  /** Closes the sheet, everything it was chosen from included. */
  onClose: () => void;
  /** Steps back to the list the sheet was chosen from, when there is one. */
  onBack?: () => void;
  /** The pane closing the sheet uncovers, when the container knows it. */
  opener?: WorkspaceTabTarget | null;
  /** Only the top sheet's pane is focused; a covered one stays as live as the pane under it. */
  isTop: boolean;
  /** Read outside the sheet's portal, so it arrives with `sheet`. */
  panelRevision: number;
}

interface SheetPaneExit {
  close: () => void;
  opener: WorkspaceTabTarget | null;
}

const SheetPaneExitContext = createContext<SheetPaneExit | null>(null);

/**
 * A tab shown in a sheet: its header (icon, title, Back, Open as tab, Close), which drags the
 * sheet, over its pane. Every sheet container renders this; only the container differs.
 */
export function SheetPane({
  sheet,
  onClose,
  onBack,
  opener = null,
  isTop,
  panelRevision,
}: SheetPaneProps) {
  const { t } = useTranslation();
  const workspace = useWorkspaceRef();
  const host = useSheetPaneHost();
  const { tab } = sheet;
  const registration = getPanelRegistration(tab.target.kind);
  if (!registration) {
    throw new Error(`No panel registration for kind: ${tab.target.kind}`);
  }
  const descriptor = registration.useDescriptor(tab.target as never, {
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    tabId: tab.tabId,
  });
  const attributes = usePanelInstanceAttributes({
    workspace,
    tabId: tab.tabId,
  });
  const title = attributes.title ?? descriptor.label;

  const openTabInFront = useWorkspaceLayoutStore((state) => state.openTabInFront);
  const workspaceKey = workspace.key;
  const handleOpenAsTab = useCallback(
    () => openTabInFront(workspaceKey, sheet),
    [openTabInFront, sheet, workspaceKey],
  );
  const filePath = tab.target.kind === "file" ? tab.target.path : null;
  const header = useMemo<SheetHeader>(
    () => ({
      title,
      leading: <ThemedPanelIcon icon={descriptor.icon} size={16} />,
      back: onBack ? { onPress: onBack } : undefined,
      // The sheet is for looking; the full-screen glyph takes the tab out of the sheet and into
      // the switcher, where it gets its composer back.
      actions: (
        <>
          {filePath === null ? null : <SheetFileMenu path={filePath} onClose={onClose} />}
          {sheet.policy.openAsTab ? (
            <SheetHeaderIconButton
              icon={Maximize2}
              label={t("workspace.sheet.openAsTab")}
              onPress={handleOpenAsTab}
              testID="sheet-tab-open-as-tab"
            />
          ) : null}
        </>
      ),
    }),
    [descriptor.icon, title, filePath, handleOpenAsTab, onBack, onClose, sheet.policy.openAsTab, t],
  );

  const tabDescriptor = useMemo<WorkspaceTabDescriptor>(
    () => ({
      key: tab.tabId,
      tabId: tab.tabId,
      kind: tab.target.kind,
      target: tab.target,
      state: tab.state,
    }),
    [tab],
  );
  const exit = useMemo<SheetPaneExit>(() => ({ close: onClose, opener }), [onClose, opener]);
  const isPaneFocused = isTop && host.isWorkspaceFocused;
  useViewedAgent({
    sourceId: `${workspaceKey}:sheet:${tab.tabId}`,
    serverId: workspace.serverId,
    agentId: isPaneFocused && tab.target.kind === "agent" ? tab.target.agentId : null,
  });

  return (
    <SheetPaneExitContext.Provider value={exit}>
      <View style={styles.pane}>
        {/* The body scrolls on its own, so the header is where the sheet drags from. */}
        <SheetDragArea>
          <SheetHeaderView header={header} onClose={onClose} testID="sheet-tab-header" />
        </SheetDragArea>
        <SheetBottomInset
          style={styles.body}
          role="dialog"
          aria-label={title}
          testID="sheet-tab-body"
        >
          <WorkspacePaneContent
            tab={tabDescriptor}
            panelRevision={panelRevision}
            paneId={null}
            host="sheet"
            onCloseCurrentTab={onClose}
            isWorkspaceFocused={host.isWorkspaceFocused}
            isPaneFocused={isPaneFocused}
          />
        </SheetBottomInset>
      </View>
    </SheetPaneExitContext.Provider>
  );
}

/** A file sheet's `…` menu. */
function SheetFileMenu({ path, onClose }: { path: string; onClose: () => void }) {
  const { t } = useTranslation();
  const workspace = useWorkspaceRef();
  const workspaceRoot = useWorkspaceDirectory(workspace.serverId, workspace.workspaceId) ?? "";
  const fileActions = useWorkspaceFileActions({
    workspace,
    workspaceRoot,
    // The sheet covers the Explorer.
    onRevealInFiles: onClose,
  });
  return (
    <DropdownMenu compactMode="sheet">
      <SheetHeaderMenuButton
        icon={Ellipsis}
        label={t("workspace.fileActions.moreActions")}
        testID="sheet-file-menu-trigger"
      />
      <DropdownMenuContent align="end" width={220} testID="sheet-file-menu">
        <WorkspaceFileActionItems
          actions={fileActions.actionsFor(path, "file")}
          revealTargetName={fileActions.revealTargetName}
          testIDBase="sheet-file-menu"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Leaves the sheet the calling pane is shown in, if any, on the way to `destination`. Answers
 * whether closing the sheet already lands there, so the caller navigates only when it does not.
 */
export function useLeaveSheet(): (destination: WorkspaceTabTarget) => boolean {
  const exit = useContext(SheetPaneExitContext);
  return useCallback(
    (destination) => {
      if (!exit) return false;
      exit.close();
      return exit.opener !== null && workspaceTabTargetsEqual(exit.opener, destination);
    },
    [exit],
  );
}

const styles = StyleSheet.create({
  pane: {
    flex: 1,
    minHeight: 0,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
});
