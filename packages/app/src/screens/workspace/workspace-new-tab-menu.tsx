import { useCallback, useMemo, type ComponentType, type ReactElement } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import { withUnistyles } from "react-native-unistyles";
import { useArchivedAgentsMenu } from "@/archived-agents";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Shortcut } from "@/components/ui/shortcut";
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { isIOS } from "@/constants/platform";
import { useShortcutKeys } from "@/keyboard";
import type { Theme } from "@/styles/theme";
import { reopenClosedWorkspaceTab, useCanReopenClosedWorkspaceTab } from "@/workspace-tabs/close";
import {
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchItem,
  type WorkspaceTabLaunchPurpose,
} from "@/workspace-tabs/launcher";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";
import type { PaneHost } from "@/panels/panel-manifest";
import type { PanelIconProps } from "@/panels/panel-registry";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const LAUNCH_ICON_SIZE = isIOS ? 19 : 14;
const ThemedRotateCcw = withUnistyles(RotateCcw);
const REOPEN_CLOSED_ICON = <ThemedRotateCcw size={LAUNCH_ICON_SIZE} uniProps={mutedColorMapping} />;

function LaunchItemIconGlyph({
  Icon,
  color = "",
}: {
  Icon: ComponentType<PanelIconProps>;
  color?: string;
}) {
  return <Icon size={LAUNCH_ICON_SIZE} color={color} />;
}

const ThemedLaunchItemIconGlyph = withUnistyles(LaunchItemIconGlyph);

function LaunchItemIcon({ item }: { item: WorkspaceTabLaunchItem }): ReactElement | null {
  if (item.Icon) {
    return <ThemedLaunchItemIconGlyph Icon={item.Icon} uniProps={mutedColorMapping} />;
  }
  if (item.terminalIconKey) {
    return (
      <View>
        <TerminalProfileIcon iconKey={item.terminalIconKey} size={LAUNCH_ICON_SIZE} />
      </View>
    );
  }
  return null;
}

function WorkspaceNewTabMenuItem({
  item,
  paneId,
}: {
  item: WorkspaceTabLaunchItem;
  paneId?: string;
}) {
  const leading = useMemo(() => <LaunchItemIcon item={item} />, [item]);
  const trailing = useMemo(
    () =>
      item.shortcutActionId ? <LaunchItemShortcut actionId={item.shortcutActionId} /> : undefined,
    [item.shortcutActionId],
  );
  const handleSelect = useCallback(() => item.launch({ kind: "open", paneId }), [item, paneId]);

  return (
    <DropdownMenuItem
      testID={`workspace-new-tab-menu-${item.id}`}
      leading={leading}
      trailing={trailing}
      disabled={item.disabled}
      onSelect={handleSelect}
    >
      {item.label}
    </DropdownMenuItem>
  );
}

function LaunchItemShortcut({ actionId }: { actionId: string }) {
  const keys = useShortcutKeys(actionId);
  return keys ? <Shortcut chord={keys} /> : null;
}

export function WorkspaceNewTabMenuContent({
  workspace,
  purpose,
  host,
  panePanelKinds,
  paneId,
}: {
  workspace: WorkspaceRef;
  purpose: WorkspaceTabLaunchPurpose;
  host: PaneHost;
  panePanelKinds: readonly WorkspaceTabTarget["kind"][];
  paneId?: string;
}) {
  const { t } = useTranslation();
  const showRecoveryRows = host === "main";
  const canReopenClosedTab = useCanReopenClosedWorkspaceTab(
    showRecoveryRows ? workspace.key : null,
  );
  const archivedAgents = useArchivedAgentsMenu(showRecoveryRows ? workspace : null);
  const handleReopenClosedTab = useCallback(() => {
    void reopenClosedWorkspaceTab(workspace.key);
  }, [workspace.key]);
  const reopenShortcut = useMemo(
    () => <LaunchItemShortcut actionId="paseo/workspace.tab.reopen-closed" />,
    [],
  );
  const groups = useWorkspaceTabLaunchCatalog({
    serverId: workspace.serverId,
    purpose,
    host,
    surface: "menu",
    panePanelKinds,
  });

  return (
    <DropdownMenuContent
      side="bottom"
      align="start"
      offset={4}
      minWidth={200}
      sheetTitle={isIOS ? t("workspace.tabs.actions.newTab") : undefined}
      pages={archivedAgents.pages}
      testID="workspace-new-tab-menu"
    >
      {groups.map((group, index) => (
        <View key={group.id}>
          {index > 0 ? <DropdownMenuSeparator /> : null}
          {group.label ? <DropdownMenuLabel>{group.label}</DropdownMenuLabel> : null}
          {group.items.map((item) => (
            <WorkspaceNewTabMenuItem key={item.id} item={item} paneId={paneId} />
          ))}
          {group.accessory ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                testID={`workspace-new-tab-menu-${group.accessory.id}`}
                onSelect={group.accessory.run}
              >
                {group.accessory.label}
              </DropdownMenuItem>
            </>
          ) : null}
          {index === 0 && showRecoveryRows ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                testID="workspace-new-tab-menu-reopen-closed"
                leading={REOPEN_CLOSED_ICON}
                trailing={reopenShortcut}
                disabled={!canReopenClosedTab}
                onSelect={handleReopenClosedTab}
              >
                {t("workspace.tabs.actions.reopenClosedTab")}
              </DropdownMenuItem>
              {archivedAgents.trigger}
            </>
          ) : null}
        </View>
      ))}
    </DropdownMenuContent>
  );
}
