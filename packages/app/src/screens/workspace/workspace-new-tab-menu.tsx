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
import { useShortcutKeys } from "@/keyboard";
import type { Theme } from "@/styles/theme";
import { reopenClosedWorkspaceTab, useCanReopenClosedWorkspaceTab } from "@/workspace-tabs/close";
import {
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchItem,
  type WorkspaceTabLaunchPurpose,
} from "@/workspace-tabs/launcher";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { PaneHost } from "@/panels/panel-manifest";
import type { PanelIconProps } from "@/panels/panel-registry";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedRotateCcw = withUnistyles(RotateCcw);
const REOPEN_CLOSED_ICON = <ThemedRotateCcw size={14} uniProps={mutedColorMapping} />;

function LaunchItemIconGlyph({
  Icon,
  color = "",
}: {
  Icon: ComponentType<PanelIconProps>;
  color?: string;
}) {
  return <Icon size={14} color={color} />;
}

const ThemedLaunchItemIconGlyph = withUnistyles(LaunchItemIconGlyph);

function LaunchItemIcon({ item }: { item: WorkspaceTabLaunchItem }): ReactElement | null {
  if (item.Icon) {
    return <ThemedLaunchItemIconGlyph Icon={item.Icon} uniProps={mutedColorMapping} />;
  }
  if (item.terminalIconKey) {
    return (
      <View>
        <TerminalProfileIcon iconKey={item.terminalIconKey} size={14} />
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
  serverId,
  workspaceId,
  purpose,
  host,
  panePanelKinds,
  paneId,
}: {
  serverId: string;
  workspaceId?: string;
  purpose: WorkspaceTabLaunchPurpose;
  host: PaneHost;
  panePanelKinds: readonly WorkspaceTabTarget["kind"][];
  paneId?: string;
}) {
  const { t } = useTranslation();
  const showRecoveryRows = host === "main" && Boolean(workspaceId);
  const workspaceKey = useMemo(
    () =>
      showRecoveryRows && workspaceId
        ? buildWorkspaceTabPersistenceKey({ serverId, workspaceId })
        : null,
    [serverId, showRecoveryRows, workspaceId],
  );
  const canReopenClosedTab = useCanReopenClosedWorkspaceTab(workspaceKey);
  const archivedAgents = useArchivedAgentsMenu(
    useMemo(
      () => (showRecoveryRows && workspaceId ? { serverId, workspaceId } : null),
      [serverId, showRecoveryRows, workspaceId],
    ),
  );
  const handleReopenClosedTab = useCallback(() => {
    if (workspaceKey) {
      void reopenClosedWorkspaceTab(workspaceKey);
    }
  }, [workspaceKey]);
  const reopenShortcut = useMemo(
    () => <LaunchItemShortcut actionId="paseo/workspace.tab.reopen-closed" />,
    [],
  );
  const groups = useWorkspaceTabLaunchCatalog({
    serverId,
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
