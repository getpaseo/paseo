import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Pressable,
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import { useTranslation } from "react-i18next";
import Pencil from "lucide-react-native/icons/pencil";
import Plus from "lucide-react-native/icons/plus";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  openArchivedAgentInTab,
  showAllArchivedAgents,
  useArchivedAgentsLauncher,
  type ArchivedAgent,
} from "@/archived-agents";
import { getCommandCenterIcon } from "@/command-center/icon";
import { useProviderIcon } from "@/components/provider-icons";
import { SettingsCard } from "@/components/settings";
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { Shortcut } from "@/components/ui/shortcut";
import { isIOS, isWeb } from "@/constants/platform";
import { useShortcutKeys } from "@/keyboard";
import { useActionHandler, useActionScope } from "@/actions";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { definePanel, type PanelIconProps } from "@/panels/panel-registry";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";
import { formatCompactTimeAgo } from "@/utils/time";
import {
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchItem,
} from "@/workspace-tabs/launcher";

const ThemedPlus = withUnistyles(Plus);
const ThemedPencil = withUnistyles(Pencil);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const extraMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundExtraMuted,
});
/** Every launcher row leads with the same glyph box so labels share one rail. */
const LAUNCHER_ICON_SIZE = isIOS ? ICON_SIZE.lg : ICON_SIZE.md;
const LAUNCHER_MAX_WIDTH = 380;
/** Cap top centering inset so launchers + up to 3 archived agent rows stay visible in an 800px window. */
const MAX_TOP_SPACER_HEIGHT = isIOS ? 0 : SPACING[16];
const EDIT_PROFILES_HIT_SIZE = ICON_SIZE.xs + SPACING[2];
const ROW_DATA_SET = { newTabLauncherRow: "true" };
const ROW_SELECTOR = '[data-new-tab-launcher-row="true"]';

function LauncherIcon({
  Icon,
  color = "",
}: {
  Icon: ComponentType<PanelIconProps>;
  color?: string;
}) {
  return <Icon size={LAUNCHER_ICON_SIZE} color={color} />;
}

const ThemedLauncherIcon = withUnistyles(LauncherIcon);

function LauncherShortcut({ actionId }: { actionId: string }): ReactElement | null {
  const keys = useShortcutKeys(actionId);
  return keys ? <Shortcut chord={keys} /> : null;
}

const NEW_TAB_PANEL_ACTIONS = [
  "paseo/workspace.tab.target.agent",
  "paseo/workspace.terminal.new",
  "paseo/workspace.tab.target.browser",
  "paseo/workspace.tab.target.changes",
  "paseo/workspace.tab.target.files",
] as const;

function launcherForAction(
  actionId: string,
  itemsById: ReadonlyMap<string, WorkspaceTabLaunchItem>,
): WorkspaceTabLaunchItem | undefined {
  switch (actionId) {
    case "paseo/workspace.tab.target.agent":
      return itemsById.get("agent");
    case "paseo/workspace.terminal.new":
      return itemsById.get("terminal");
    case "paseo/workspace.tab.target.browser":
      return itemsById.get("browser");
    case "paseo/workspace.tab.target.changes":
      return itemsById.get("changes") ?? itemsById.get("diff");
    case "paseo/workspace.tab.target.files":
      return itemsById.get("files");
    default:
      return undefined;
  }
}

function rowStyle({
  pressed,
  hovered = false,
  focused = false,
}: PressableStateCallbackType & { hovered?: boolean; focused?: boolean }) {
  return [
    styles.row,
    (hovered || focused) && styles.rowHovered,
    focused && styles.rowFocused,
    pressed && styles.rowPressed,
  ];
}

function editProfilesStyle({ pressed, hovered }: PressableStateCallbackType) {
  return [styles.editProfiles, (hovered || pressed) && styles.editProfilesHovered];
}

function showAllStyle({ pressed, hovered }: PressableStateCallbackType) {
  return [styles.showAll, (hovered || pressed) && styles.showAllHovered];
}

function EditProfilesButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={isIOS ? 10 : undefined}
      style={editProfilesStyle}
      testID="workspace-new-tab-edit-terminal-profiles"
    >
      <View style={styles.editProfilesGlyph}>
        <ThemedPencil size={ICON_SIZE.xs} uniProps={extraMutedColorMapping} />
      </View>
    </Pressable>
  );
}

function ShowAllArchivedButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={isIOS ? 8 : undefined}
      style={showAllStyle}
      testID="workspace-new-tab-archived-show-all"
    >
      {({ hovered, pressed }) => (
        <Text style={[styles.showAllText, (hovered || pressed) && styles.showAllTextHovered]}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

function LauncherGroup({ children }: { children: ReactNode }) {
  if (!isIOS) return children;
  return <SettingsCard leadingIcons>{children}</SettingsCard>;
}

function NewTabRow({
  label,
  leading,
  trailing,
  disabled = false,
  onPress,
  testID,
}: {
  label: string;
  leading: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      dataSet={ROW_DATA_SET}
      disabled={disabled}
      onPress={onPress}
      style={rowStyle}
      tabIndex={-1}
      testID={testID}
    >
      {leading}
      <Text numberOfLines={isIOS ? 2 : 1} style={styles.rowLabel}>
        {label}
      </Text>
      {trailing}
    </Pressable>
  );
}

function LauncherRow({ item }: { item: WorkspaceTabLaunchItem }) {
  const { tabId } = usePaneContext();
  const handlePress = useCallback(() => {
    item.launch({ kind: "replace", tabId });
  }, [item, tabId]);

  const leading = (
    <>
      {item.Icon ? <ThemedLauncherIcon Icon={item.Icon} uniProps={mutedColorMapping} /> : null}
      {item.terminalIconKey ? (
        <TerminalProfileIcon iconKey={item.terminalIconKey} size={LAUNCHER_ICON_SIZE} />
      ) : null}
    </>
  );

  const trailing = useMemo(
    () => (item.shortcutActionId ? <LauncherShortcut actionId={item.shortcutActionId} /> : null),
    [item.shortcutActionId],
  );

  return (
    <NewTabRow
      label={item.label}
      leading={leading}
      trailing={trailing}
      disabled={item.disabled}
      onPress={handlePress}
      testID={`workspace-new-tab-${item.id}`}
    />
  );
}

function ArchivedAgentRow({ agent, replaceTabId }: { agent: ArchivedAgent; replaceTabId: string }) {
  const { t } = useTranslation();
  const title = agent.title || t("agentList.fallbackTitle");
  const Icon = getCommandCenterIcon(useProviderIcon(agent.provider, agent.serverId));
  const handlePress = useCallback(() => {
    openArchivedAgentInTab({
      serverId: agent.serverId,
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      replaceTabId,
    });
  }, [agent.id, agent.serverId, agent.workspaceId, replaceTabId]);
  const leading = useMemo(() => <Icon size={LAUNCHER_ICON_SIZE} />, [Icon]);
  const trailing = useMemo(
    () => (
      <Text style={styles.archivedTime} numberOfLines={1}>
        {formatCompactTimeAgo(agent.archivedAt)}
      </Text>
    ),
    [agent.archivedAt],
  );

  return (
    <NewTabRow
      label={title}
      leading={leading}
      trailing={trailing}
      onPress={handlePress}
      testID={`workspace-new-tab-archived-${agent.id}`}
    />
  );
}

function useNewTabDescriptor() {
  const { t } = useTranslation();
  const label = t("workspace.tabs.actions.newTab");
  return {
    label,
    subtitle: label,
    tooltip: label,
    titleState: "ready" as const,
    icon: ThemedPlus,
    statusBucket: null,
  };
}

const NewTabPanel = memo(function NewTabPanel(): ReactElement {
  const { t } = useTranslation();
  const { host, workspace, tabId } = usePaneContext();
  const { serverId } = workspace;
  const { isInteractive, focusPane } = usePaneFocus();
  const containerRef = useRef<View | null>(null);
  const [scrollViewportHeight, setScrollViewportHeight] = useState<number | null>(null);
  const [launchersHeight, setLaunchersHeight] = useState<number | null>(null);
  const groups = useWorkspaceTabLaunchCatalog({
    serverId,
    purpose: host === "explorer" ? "supporting" : "primary",
    host,
    surface: "panel",
  });
  const showArchivedAgents = host === "main";
  const archived = useArchivedAgentsLauncher(showArchivedAgents ? workspace : null);
  const showArchivedGroup = showArchivedAgents && archived.agents.length > 0;
  const itemsById = useMemo(
    () => new Map(groups.flatMap((group) => group.items).map((item) => [item.id, item])),
    [groups],
  );
  const handlesWorkspaceShortcuts = isInteractive && host === "main";

  const handleScrollLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = event.nativeEvent.layout.height;
    setScrollViewportHeight((current) => (current === nextHeight ? current : nextHeight));
  }, []);

  const handleLaunchersLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = event.nativeEvent.layout.height;
    setLaunchersHeight((current) => (current === nextHeight ? current : nextHeight));
  }, []);

  // Lock the space above the launchers to half the remaining viewport (capped at 64px) so
  // launchers stay pinned and 3 archived rows still clear the bottom edge at 1280x800.
  const lockedTopHeight =
    scrollViewportHeight !== null && launchersHeight !== null
      ? Math.min(
          MAX_TOP_SPACER_HEIGHT,
          Math.max(0, (scrollViewportHeight - SPACING[6] * 2 - launchersHeight) / 2),
        )
      : null;

  useEffect(() => {
    if (!isWeb || !isInteractive) return;
    const container: unknown = containerRef.current;
    if (!(container instanceof HTMLElement)) return;
    const webContainer = container as HTMLElement;

    function rows() {
      return Array.from(webContainer.querySelectorAll(ROW_SELECTOR)) as HTMLElement[];
    }
    function focusFirstRow() {
      rows()[0]?.focus({ preventScroll: true });
    }
    function handlePointerDown(event: PointerEvent) {
      focusPane();
      if (!(event.target instanceof Element) || !event.target.closest(ROW_SELECTOR)) {
        requestAnimationFrame(focusFirstRow);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      const availableRows = rows();
      const currentIndex = availableRows.findIndex((row) => row === document.activeElement);
      let direction = 0;
      if (event.key === "ArrowDown") {
        direction = 1;
      } else if (event.key === "ArrowUp") {
        direction = -1;
      }
      if (direction !== 0 && availableRows.length > 0) {
        event.preventDefault();
        let start = currentIndex;
        if (currentIndex < 0) {
          start = direction > 0 ? -1 : 0;
        }
        const nextIndex = (start + direction + availableRows.length) % availableRows.length;
        availableRows[nextIndex]?.focus();
      }
      if (event.key === "Enter" && currentIndex >= 0) {
        event.preventDefault();
        availableRows[currentIndex]?.click();
      }
    }

    webContainer.addEventListener("pointerdown", handlePointerDown, true);
    webContainer.addEventListener("keydown", handleKeyDown);
    focusFirstRow();
    return () => {
      webContainer.removeEventListener("pointerdown", handlePointerDown, true);
      webContainer.removeEventListener("keydown", handleKeyDown);
    };
  }, [focusPane, isInteractive]);

  // The panel stands in for the tab it will replace, so its launchers take the
  // new-tab keys ahead of the workspace while it holds the pane's focus.
  const actionScope = useActionScope("paseo/new-tab", { active: handlesWorkspaceShortcuts });
  useActionHandler(
    NEW_TAB_PANEL_ACTIONS,
    ({ actionId }) => {
      const item = launcherForAction(actionId, itemsById);
      if (!item) return { handled: false };
      item.launch({ kind: "replace", tabId });
    },
    { scope: actionScope },
  );

  return (
    <View ref={containerRef} style={styles.container} testID="workspace-new-tab-panel">
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        onLayout={handleScrollLayout}
      >
        <View
          style={[
            styles.topSpacer,
            lockedTopHeight !== null
              ? { flexGrow: 0, flexShrink: 0, flexBasis: "auto", height: lockedTopHeight }
              : null,
          ]}
        />
        <View
          style={styles.rail}
          onLayout={handleLaunchersLayout}
          testID="workspace-new-tab-launchers"
        >
          {groups.map((group) => (
            <View key={group.id} style={styles.group}>
              {group.label ? (
                <View style={styles.groupHeader}>
                  <Text style={styles.groupLabel}>{group.label}</Text>
                  {group.accessory ? (
                    <EditProfilesButton
                      label={group.accessory.label}
                      onPress={group.accessory.run}
                    />
                  ) : null}
                </View>
              ) : null}
              <LauncherGroup>
                {group.items.map((item) => (
                  <LauncherRow key={item.id} item={item} />
                ))}
              </LauncherGroup>
            </View>
          ))}
        </View>
        <View
          style={[
            styles.rail,
            styles.bottomSlot,
            lockedTopHeight !== null
              ? { flexGrow: 0, flexShrink: 0, flexBasis: "auto", minHeight: lockedTopHeight }
              : null,
          ]}
        >
          {showArchivedGroup ? (
            <View
              style={[styles.group, styles.archivedGroup]}
              testID="workspace-new-tab-archived-group"
            >
              <View style={styles.groupHeader}>
                <Text style={styles.groupLabel}>{t("archivedAgents.title")}</Text>
                {archived.hasMore ? (
                  <ShowAllArchivedButton
                    label={t("archivedAgents.showAll")}
                    onPress={showAllArchivedAgents}
                  />
                ) : null}
              </View>
              <LauncherGroup>
                {archived.agents.map((agent) => (
                  <ArchivedAgentRow key={agent.id} agent={agent} replaceTabId={tabId} />
                ))}
              </LauncherGroup>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
});

export const newTabPanelRegistration = definePanel("new_tab", {
  component: NewTabPanel,
  useDescriptor: useNewTabDescriptor,
});

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: isIOS ? theme.colors.surface0 : undefined,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: "center",
    padding: isIOS ? theme.spacing[4] : theme.spacing[6],
  },
  topSpacer: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    maxHeight: MAX_TOP_SPACER_HEIGHT,
  },
  bottomSlot: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minHeight: 0,
  },
  rail: {
    width: "100%",
    maxWidth: LAUNCHER_MAX_WIDTH,
    gap: isIOS ? theme.spacing[5] : theme.spacing[8],
  },
  group: {
    gap: isIOS ? theme.spacing[2] : theme.spacing[1],
  },
  archivedGroup: {
    paddingTop: isIOS ? theme.spacing[5] : theme.spacing[8],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: isIOS ? theme.spacing[3] : theme.spacing[2],
    minHeight: isIOS ? 52 : 44,
    paddingVertical: isIOS ? theme.spacing[2] : undefined,
    paddingHorizontal: isIOS ? theme.spacing[4] : theme.spacing[3],
    borderRadius: isIOS ? 0 : theme.borderRadius.lg,
    borderWidth: isIOS ? 0 : theme.borderWidth[1],
    borderColor: "transparent",
    outlineWidth: 0,
    outlineColor: "transparent",
    backgroundColor: isIOS ? "transparent" : theme.colors.surface1,
  },
  rowHovered: { backgroundColor: theme.colors.surface2 },
  rowFocused: { borderColor: theme.colors.borderAccent },
  rowPressed: {
    opacity: 0.85,
    ...(isIOS ? { backgroundColor: theme.colors.interactionHighlight } : {}),
  },
  rowLabel: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: isIOS ? theme.fontSize.lg : undefined,
  },
  archivedTime: {
    fontSize: isIOS ? theme.fontSize.base : theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: isIOS ? theme.spacing[4] : 2,
  },
  groupLabel: {
    color: isIOS ? theme.colors.foregroundMuted : theme.colors.foregroundExtraMuted,
    fontSize: isIOS ? theme.fontSize.base : theme.fontSize.sm,
    // Without an explicit line height the font's ascent/descent split the text box
    // unevenly and the label rides above the accessory beside it.
    lineHeight: EDIT_PROFILES_HIT_SIZE,
  },
  // The box is the hover target; the negative margin cancels its growth on every
  // side, so its layout footprint stays the glyph and the header keeps its height.
  editProfiles: {
    width: EDIT_PROFILES_HIT_SIZE,
    height: EDIT_PROFILES_HIT_SIZE,
    margin: -(EDIT_PROFILES_HIT_SIZE - ICON_SIZE.xs) / 2,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  // Opacity sits on the whole glyph, not per path — the pencil's two strokes
  // overlap and would render unevenly if each faded on its own.
  editProfilesGlyph: {
    opacity: theme.opacity[50],
  },
  editProfilesHovered: {
    backgroundColor: theme.colors.surface2,
  },
  showAll: {
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 2,
    marginHorizontal: -theme.spacing[1.5],
    marginVertical: -2,
    borderRadius: theme.borderRadius.md,
  },
  showAllHovered: {
    backgroundColor: theme.colors.surface2,
  },
  showAllText: {
    color: theme.colors.foregroundMuted,
    fontSize: isIOS ? theme.fontSize.base : theme.fontSize.sm,
    lineHeight: EDIT_PROFILES_HIT_SIZE,
  },
  showAllTextHovered: {
    color: theme.colors.foreground,
  },
}));
