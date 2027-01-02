import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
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
  type PointerEvent,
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
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { isHoverPointerEvent, readPointerPoint } from "@/components/ui/list-navigation";
import {
  registerActiveOptionNode,
  scrollActiveOptionIntoView,
} from "@/components/ui/scroll-active-option";
import { Shortcut } from "@/components/ui/shortcut";
import {
  hasFocusedTextInput,
  hasFocusManagingOverlay,
  useHardwareKeyboardPresent,
  useOverlayKeyHandler,
  useShortcutKeys,
} from "@/keyboard";
import { useActionHandler, useActionScope } from "@/actions";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { definePanel, type PanelIconProps } from "@/panels/panel-registry";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";
import { describeCompactTimeAgo } from "@/utils/time";
import {
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchItem,
} from "@/workspace-tabs/launcher";
import {
  createNewTabNavigationController,
  type NewTabNavigableRow,
  type NewTabNavigationController,
} from "./new-tab-navigation";

const ThemedPlus = withUnistyles(Plus);
const ThemedPencil = withUnistyles(Pencil);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const extraMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundExtraMuted,
});
/** Every launcher row leads with the same glyph box so labels share one rail. */
const LAUNCHER_ICON_SIZE = ICON_SIZE.md;
const LAUNCHER_MAX_WIDTH = 380;
/** Cap top centering inset so launchers + up to 3 archived agent rows stay visible in an 800px window. */
const MAX_TOP_SPACER_HEIGHT = SPACING[16];
const EDIT_PROFILES_HIT_SIZE = ICON_SIZE.xs + SPACING[2];
const ROW_DATA_SET = { newTabLauncherRow: "true" };
const NEW_TAB_ACTIVE_KEYS = ["ArrowDown", "ArrowUp", "Home", "End", "Enter"] as const;
const NEW_TAB_IDLE_KEYS = [] as const;

interface NewTabRowBinding {
  activeRowId: string | null;
  selectionOwned: boolean;
  suppressHover: boolean;
  optionIdFor: (rowId: string) => string;
  registerRowNode: (rowId: string, node: View | null) => void;
  controller: NewTabNavigationController;
}

interface LauncherGroupView {
  id: string;
  label?: string | null;
  accessory?: { label: string; run: () => void };
  entries: Array<{ rowId: string; item: WorkspaceTabLaunchItem; activate: () => void }>;
}

interface ArchivedAgentEntry {
  rowId: string;
  agent: ArchivedAgent;
  activate: () => void;
}

function launcherRowId(itemId: string): string {
  return `launcher:${itemId}`;
}

function archivedRowId(agentId: string): string {
  return `archived:${agentId}`;
}

function buildNewTabRowModels({
  groups,
  archivedAgents,
  showArchivedGroup,
  tabId,
}: {
  groups: ReadonlyArray<{
    id: string;
    label?: string | null;
    accessory?: { label: string; run: () => void };
    items: readonly WorkspaceTabLaunchItem[];
  }>;
  archivedAgents: readonly ArchivedAgent[];
  showArchivedGroup: boolean;
  tabId: string;
}): {
  launcherGroups: LauncherGroupView[];
  archivedEntries: ArchivedAgentEntry[];
  navigableRows: NewTabNavigableRow[];
} {
  const navigableRows: NewTabNavigableRow[] = [];
  const launcherGroups: LauncherGroupView[] = [];

  for (const group of groups) {
    const entries: LauncherGroupView["entries"] = [];
    for (const item of group.items) {
      const rowId = launcherRowId(item.id);
      const activate = () => item.launch({ kind: "replace", tabId });
      entries.push({ rowId, item, activate });
      navigableRows.push({ id: rowId, disabled: Boolean(item.disabled), activate });
    }
    launcherGroups.push({
      id: group.id,
      label: group.label,
      accessory: group.accessory,
      entries,
    });
  }

  const archivedEntries: ArchivedAgentEntry[] = [];
  if (showArchivedGroup) {
    for (const agent of archivedAgents) {
      const rowId = archivedRowId(agent.id);
      const activate = () =>
        openArchivedAgentInTab({
          serverId: agent.serverId,
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          replaceTabId: tabId,
        });
      archivedEntries.push({ rowId, agent, activate });
      navigableRows.push({ id: rowId, disabled: false, activate });
    }
  }

  return { launcherGroups, archivedEntries, navigableRows };
}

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
  "paseo.workspace.tab.target.agent",
  "paseo.workspace.terminal.new",
  "paseo.workspace.tab.target.browser",
  "paseo.workspace.tab.target.changes",
  "paseo.workspace.tab.target.files",
] as const;

function launcherForAction(
  actionId: string,
  itemsById: ReadonlyMap<string, WorkspaceTabLaunchItem>,
): WorkspaceTabLaunchItem | undefined {
  switch (actionId) {
    case "paseo.workspace.tab.target.agent":
      return itemsById.get("agent");
    case "paseo.workspace.terminal.new":
      return itemsById.get("terminal");
    case "paseo.workspace.tab.target.browser":
      return itemsById.get("browser");
    case "paseo.workspace.tab.target.changes":
      return itemsById.get("changes") ?? itemsById.get("diff");
    case "paseo.workspace.tab.target.files":
      return itemsById.get("files");
    default:
      return undefined;
  }
}

function editProfilesStyle({ pressed, hovered }: PressableStateCallbackType) {
  return [styles.editProfiles, (hovered || pressed) && styles.editProfilesHovered];
}

function showAllStyle({ pressed, hovered }: PressableStateCallbackType) {
  return [styles.showAll, (hovered || pressed) && styles.showAllHovered];
}

function EditProfilesButton({
  label,
  onPress,
  onPointerDown,
}: {
  label: string;
  onPress: () => void;
  onPointerDown: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPointerDown={onPointerDown}
      onPress={onPress}
      style={editProfilesStyle}
      testID="workspace-new-tab-edit-terminal-profiles"
    >
      <View style={styles.editProfilesGlyph}>
        <ThemedPencil size={ICON_SIZE.xs} uniProps={extraMutedColorMapping} />
      </View>
    </Pressable>
  );
}

function ShowAllArchivedButton({
  label,
  onPress,
  onPointerDown,
}: {
  label: string;
  onPress: () => void;
  onPointerDown: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPointerDown={onPointerDown}
      onPress={onPress}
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

function NewTabRow({
  rowId,
  label,
  leading,
  trailing,
  disabled = false,
  onPress,
  binding,
  testID,
}: {
  rowId: string;
  label: string;
  leading: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
  onPress: () => void;
  binding: NewTabRowBinding;
  testID: string;
}) {
  const { controller, registerRowNode, optionIdFor, activeRowId, selectionOwned, suppressHover } =
    binding;
  const isActive = selectionOwned && activeRowId === rowId;
  const setRef = useCallback(
    (node: View | null) => {
      registerRowNode(rowId, node);
    },
    [registerRowNode, rowId],
  );
  const handleFocus = useCallback(() => {
    controller.onRowFocus(rowId);
  }, [controller, rowId]);
  const handleBlur = useCallback(() => {
    controller.onRowBlur(rowId);
  }, [controller, rowId]);
  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      if (!isHoverPointerEvent(event)) return;
      controller.onRowPointerMove(rowId, disabled, readPointerPoint(event));
    },
    [controller, disabled, rowId],
  );
  const style = useCallback(
    ({
      pressed,
      hovered = false,
      focused = false,
    }: PressableStateCallbackType & { hovered?: boolean; focused?: boolean }) => {
      const showFocused = !disabled && (focused || isActive);
      const showHovered = !disabled && !suppressHover && hovered;
      return [
        styles.row,
        (showHovered || showFocused) && styles.rowHovered,
        showFocused && styles.rowFocused,
        pressed && !disabled && styles.rowPressed,
        disabled && styles.rowDisabled,
      ];
    },
    [disabled, isActive, suppressHover],
  );

  return (
    <Pressable
      ref={setRef}
      nativeID={optionIdFor(rowId)}
      accessibilityRole="button"
      accessibilityLabel={label}
      dataSet={ROW_DATA_SET}
      disabled={disabled}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onPointerDown={controller.onControlPointerDown}
      onPointerMove={handlePointerMove}
      onPress={onPress}
      style={style}
      tabIndex={-1}
      testID={testID}
    >
      {leading}
      <Text numberOfLines={1} style={styles.rowLabel}>
        {label}
      </Text>
      {trailing}
    </Pressable>
  );
}

function LauncherRow({
  rowId,
  item,
  onPress,
  binding,
}: {
  rowId: string;
  item: WorkspaceTabLaunchItem;
  onPress: () => void;
  binding: NewTabRowBinding;
}) {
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
      rowId={rowId}
      label={item.label}
      leading={leading}
      trailing={trailing}
      disabled={item.disabled}
      onPress={onPress}
      binding={binding}
      testID={`workspace-new-tab-${item.id}`}
    />
  );
}

function ArchivedAgentRow({
  rowId,
  agent,
  onPress,
  binding,
}: {
  rowId: string;
  agent: ArchivedAgent;
  onPress: () => void;
  binding: NewTabRowBinding;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const title = agent.title || t("agentList.fallbackTitle");
  const Icon = getCommandCenterIcon(useProviderIcon(agent.provider, agent.serverId));
  const leading = useMemo(() => <Icon size={LAUNCHER_ICON_SIZE} />, [Icon]);
  const trailing = useMemo(
    () => (
      <Text style={styles.archivedTime} numberOfLines={1}>
        {describeCompactTimeAgo(agent.archivedAt, new Date(), t, language).label}
      </Text>
    ),
    [agent.archivedAt, language, t],
  );

  return (
    <NewTabRow
      rowId={rowId}
      label={title}
      leading={leading}
      trailing={trailing}
      onPress={onPress}
      binding={binding}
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
  const hasHardwareKeyboard = useHardwareKeyboardPresent();
  const panelInstanceId = useId();
  const scrollViewRef = useRef<ScrollView | null>(null);
  const focusPaneRef = useRef(focusPane);
  focusPaneRef.current = focusPane;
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
  const { launcherGroups, archivedEntries, navigableRows } = useMemo(
    () =>
      buildNewTabRowModels({
        groups,
        archivedAgents: archived.agents,
        showArchivedGroup,
        tabId,
      }),
    [archived.agents, groups, showArchivedGroup, tabId],
  );
  const handlesWorkspaceShortcuts = isInteractive && host === "main";

  const optionIdFor = useCallback(
    (rowId: string) => `new-tab-${panelInstanceId}-${rowId}`,
    [panelInstanceId],
  );

  const controller = useMemo(
    () =>
      createNewTabNavigationController({
        hasFocusedTextInput,
        hasActiveOverlay: hasFocusManagingOverlay,
        onFocusPane: () => focusPaneRef.current(),
        onScrollRowIntoView: (rowId) => {
          scrollActiveOptionIntoView(scrollViewRef, optionIdFor(rowId));
        },
      }),
    [optionIdFor],
  );

  const navState = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    controller.setRows(navigableRows);
  }, [controller, navigableRows]);

  useEffect(() => {
    controller.setEnvironment({ isInteractive, hasHardwareKeyboard });
  }, [controller, hasHardwareKeyboard, isInteractive]);

  useEffect(() => () => controller.dispose(), [controller]);

  const registerRowNode = useCallback(
    (rowId: string, node: View | null) => {
      registerActiveOptionNode(optionIdFor(rowId), node);
      controller.registerNode(rowId, node);
    },
    [controller, optionIdFor],
  );

  useOverlayKeyHandler({
    active: isInteractive,
    layer: 0,
    keys: navState.selectionOwned ? NEW_TAB_ACTIVE_KEYS : NEW_TAB_IDLE_KEYS,
    onKeyDown: controller.handleKeyDown,
  });

  const rowBinding = useMemo<NewTabRowBinding>(
    () => ({
      activeRowId: navState.activeRowId,
      selectionOwned: navState.selectionOwned,
      suppressHover: navState.suppressHover,
      optionIdFor,
      registerRowNode,
      controller,
    }),
    [
      navState.activeRowId,
      navState.selectionOwned,
      navState.suppressHover,
      optionIdFor,
      registerRowNode,
      controller,
    ],
  );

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

  // The panel stands in for the tab it will replace, so its launchers take the
  // new-tab keys ahead of the workspace while it holds the pane's focus.
  const actionScope = useActionScope("paseo.new-tab", { active: handlesWorkspaceShortcuts });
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
    <View
      onPointerDown={controller.onContainerPointerDown}
      style={styles.container}
      testID="workspace-new-tab-panel"
    >
      <ScrollView
        ref={scrollViewRef}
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
          {launcherGroups.map((group) => (
            <View key={group.id} style={styles.group}>
              {group.label ? (
                <View style={styles.groupHeader}>
                  <Text style={styles.groupLabel}>{group.label}</Text>
                  {group.accessory ? (
                    <EditProfilesButton
                      label={group.accessory.label}
                      onPress={group.accessory.run}
                      onPointerDown={controller.onControlPointerDown}
                    />
                  ) : null}
                </View>
              ) : null}
              {group.entries.map((entry) => (
                <LauncherRow
                  key={entry.item.id}
                  rowId={entry.rowId}
                  item={entry.item}
                  onPress={entry.activate}
                  binding={rowBinding}
                />
              ))}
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
                    onPointerDown={controller.onControlPointerDown}
                  />
                ) : null}
              </View>
              {archivedEntries.map((entry) => (
                <ArchivedAgentRow
                  key={entry.agent.id}
                  rowId={entry.rowId}
                  agent={entry.agent}
                  onPress={entry.activate}
                  binding={rowBinding}
                />
              ))}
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
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: "center",
    padding: theme.spacing[6],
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
    gap: theme.spacing[8],
  },
  group: {
    gap: theme.spacing[1],
  },
  archivedGroup: {
    paddingTop: theme.spacing[8],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 44,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: "transparent",
    outlineWidth: 0,
    outlineColor: "transparent",
    backgroundColor: theme.colors.surface1,
  },
  rowHovered: { backgroundColor: theme.colors.surface2 },
  rowFocused: { borderColor: theme.colors.borderAccent },
  rowPressed: { opacity: 0.85 },
  rowDisabled: { opacity: 0.5 },
  rowLabel: { flex: 1, color: theme.colors.foreground },
  archivedTime: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2,
  },
  groupLabel: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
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
    fontSize: theme.fontSize.sm,
    lineHeight: EDIT_PROFILES_HIT_SIZE,
  },
  showAllTextHovered: {
    color: theme.colors.foreground,
  },
}));
