import {
  memo,
  useCallback,
  useEffect,
  useId,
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
import {
  registerActiveOptionNode,
  scrollActiveOptionIntoView,
} from "@/components/ui/scroll-active-option";
import { Shortcut } from "@/components/ui/shortcut";
import {
  hasFocusedTextInput,
  useHardwareKeyboardPresent,
  useOverlayKeyHandler,
  useShortcutKeys,
  type KeyboardInputEvent,
} from "@/keyboard";
import { useActionHandler, useActionScope } from "@/actions";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { definePanel, type PanelIconProps } from "@/panels/panel-registry";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";
import { formatCompactTimeAgo } from "@/utils/time";
import {
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchItem,
} from "@/workspace-tabs/launcher";
import {
  findFirstEnabledRowId,
  findLastEnabledRowId,
  hasPointerMoved,
  stepEnabledRowId,
  type NewTabNavigableRow,
  type NewTabPointerPoint,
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

interface FocusableRowNode {
  focus?: (options?: { preventScroll?: boolean }) => void;
}

interface NewTabExecutableRow extends NewTabNavigableRow {
  activate: () => void;
}

interface NewTabRowBinding {
  activeRowId: string | null;
  selectionOwned: boolean;
  suppressHover: boolean;
  optionIdFor: (rowId: string) => string;
  registerRowNode: (rowId: string, node: View | null) => void;
  onRowFocus: (rowId: string) => void;
  onRowBlur: (rowId: string) => void;
  onRowPointerMove: (rowId: string, disabled: boolean, event: PointerEvent) => void;
  onControlPointerDown: () => void;
}

function buildNavigableRows({
  groups,
  archivedAgents,
  showArchivedGroup,
  tabId,
}: {
  groups: ReadonlyArray<{ items: readonly WorkspaceTabLaunchItem[] }>;
  archivedAgents: readonly ArchivedAgent[];
  showArchivedGroup: boolean;
  tabId: string;
}): NewTabExecutableRow[] {
  const rows: NewTabExecutableRow[] = [];
  for (const group of groups) {
    for (const item of group.items) {
      rows.push({
        id: launcherRowId(item.id),
        disabled: Boolean(item.disabled),
        activate: () => item.launch({ kind: "replace", tabId }),
      });
    }
  }
  if (!showArchivedGroup) return rows;
  for (const agent of archivedAgents) {
    rows.push({
      id: archivedRowId(agent.id),
      disabled: false,
      activate: () =>
        openArchivedAgentInTab({
          serverId: agent.serverId,
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          replaceTabId: tabId,
        }),
    });
  }
  return rows;
}

function launcherRowId(itemId: string): string {
  return `launcher:${itemId}`;
}

function archivedRowId(agentId: string): string {
  return `archived:${agentId}`;
}

function readPointerPoint(event: PointerEvent): NewTabPointerPoint | null {
  const native = event.nativeEvent as Partial<{
    clientX: number;
    clientY: number;
    pageX: number;
    pageY: number;
  }>;
  const x = native.clientX ?? native.pageX;
  const y = native.clientY ?? native.pageY;
  if (typeof x !== "number" || typeof y !== "number") return null;
  return { x, y };
}

function isMouseOrPenPointer(event: PointerEvent): boolean {
  return event.nativeEvent.pointerType !== "touch";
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
  const isActive = binding.selectionOwned && binding.activeRowId === rowId;
  const setRef = useCallback(
    (node: View | null) => {
      binding.registerRowNode(rowId, node);
    },
    [binding, rowId],
  );
  const handleFocus = useCallback(() => {
    binding.onRowFocus(rowId);
  }, [binding, rowId]);
  const handleBlur = useCallback(() => {
    binding.onRowBlur(rowId);
  }, [binding, rowId]);
  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      binding.onRowPointerMove(rowId, disabled, event);
    },
    [binding, disabled, rowId],
  );
  const style = useCallback(
    ({
      pressed,
      hovered = false,
      focused = false,
    }: PressableStateCallbackType & { hovered?: boolean; focused?: boolean }) => {
      const showFocused = !disabled && (focused || isActive);
      const showHovered = !disabled && !binding.suppressHover && hovered;
      return [
        styles.row,
        (showHovered || showFocused) && styles.rowHovered,
        showFocused && styles.rowFocused,
        pressed && !disabled && styles.rowPressed,
        disabled && styles.rowDisabled,
      ];
    },
    [binding.suppressHover, disabled, isActive],
  );

  return (
    <Pressable
      ref={setRef}
      nativeID={binding.optionIdFor(rowId)}
      accessibilityRole="button"
      accessibilityLabel={label}
      dataSet={ROW_DATA_SET}
      disabled={disabled}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onPointerDown={binding.onControlPointerDown}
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
  item,
  binding,
}: {
  item: WorkspaceTabLaunchItem;
  binding: NewTabRowBinding;
}) {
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
      rowId={launcherRowId(item.id)}
      label={item.label}
      leading={leading}
      trailing={trailing}
      disabled={item.disabled}
      onPress={handlePress}
      binding={binding}
      testID={`workspace-new-tab-${item.id}`}
    />
  );
}

function ArchivedAgentRow({
  agent,
  replaceTabId,
  binding,
}: {
  agent: ArchivedAgent;
  replaceTabId: string;
  binding: NewTabRowBinding;
}) {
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
      rowId={archivedRowId(agent.id)}
      label={title}
      leading={leading}
      trailing={trailing}
      onPress={handlePress}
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
  const rowNodesRef = useRef(new Map<string, FocusableRowNode>());
  const activeRowIdRef = useRef<string | null>(null);
  const focusedRowIdRef = useRef<string | null>(null);
  const selectionOwnedRef = useRef(false);
  const pendingFocusRowIdRef = useRef<string | null>(null);
  const pointerDownInsideControlRef = useRef(false);
  const lastPointerRef = useRef<NewTabPointerPoint | null>(null);
  const bgFocusFrameRef = useRef<number | null>(null);
  const didInitialAutoFocusRef = useRef(false);
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [selectionOwned, setSelectionOwned] = useState(false);
  const [keyboardNavLock, setKeyboardNavLock] = useState(false);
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
  const navigableRows = useMemo<readonly NewTabExecutableRow[]>(
    () =>
      buildNavigableRows({
        groups,
        archivedAgents: archived.agents,
        showArchivedGroup,
        tabId,
      }),
    [archived.agents, groups, showArchivedGroup, tabId],
  );
  const rowsRef = useRef(navigableRows);
  rowsRef.current = navigableRows;
  const handlesWorkspaceShortcuts = isInteractive && host === "main";

  const optionIdFor = useCallback(
    (rowId: string) => `new-tab-${panelInstanceId}-${rowId}`,
    [panelInstanceId],
  );

  const registerRowNode = useCallback(
    (rowId: string, node: View | null) => {
      const optionId = optionIdFor(rowId);
      registerActiveOptionNode(optionId, node);
      if (node) {
        rowNodesRef.current.set(rowId, node as unknown as FocusableRowNode);
      } else {
        rowNodesRef.current.delete(rowId);
      }
    },
    [optionIdFor],
  );

  const focusRow = useCallback(
    (rowId: string, options?: { scroll?: boolean }) => {
      activeRowIdRef.current = rowId;
      setActiveRowId(rowId);
      selectionOwnedRef.current = true;
      setSelectionOwned(true);
      pendingFocusRowIdRef.current = rowId;
      const node = rowNodesRef.current.get(rowId);
      node?.focus?.({ preventScroll: !options?.scroll });
      if (options?.scroll) {
        scrollActiveOptionIntoView(scrollViewRef, optionIdFor(rowId));
      }
      queueMicrotask(() => {
        if (pendingFocusRowIdRef.current === rowId) {
          pendingFocusRowIdRef.current = null;
        }
      });
    },
    [optionIdFor],
  );

  const focusFirstEnabledRow = useCallback(() => {
    const firstId = findFirstEnabledRowId(rowsRef.current);
    if (firstId) {
      focusRow(firstId, { scroll: false });
    }
  }, [focusRow]);

  useEffect(() => {
    if (!isInteractive) {
      didInitialAutoFocusRef.current = false;
      selectionOwnedRef.current = false;
      setSelectionOwned(false);
      return;
    }
    if (!hasHardwareKeyboard || didInitialAutoFocusRef.current) return;
    const firstId = findFirstEnabledRowId(navigableRows);
    if (!firstId) return;
    didInitialAutoFocusRef.current = true;
    focusRow(firstId, { scroll: false });
  }, [focusRow, hasHardwareKeyboard, isInteractive, navigableRows]);

  // If the active row disappears or becomes disabled while this panel owns selection, keep the
  // selection on the first remaining enabled row instead of pointing at a missing/disabled item.
  useEffect(() => {
    if (!selectionOwned) return;
    const currentId = activeRowIdRef.current;
    const stillEnabled =
      currentId !== null && navigableRows.some((row) => row.id === currentId && !row.disabled);
    if (stillEnabled) return;
    const fallbackId = findFirstEnabledRowId(navigableRows);
    if (fallbackId) {
      focusRow(fallbackId, { scroll: false });
    } else {
      activeRowIdRef.current = null;
      setActiveRowId(null);
      selectionOwnedRef.current = false;
      setSelectionOwned(false);
    }
  }, [focusRow, navigableRows, selectionOwned]);

  useEffect(() => {
    return () => {
      if (bgFocusFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(bgFocusFrameRef.current);
        bgFocusFrameRef.current = null;
      }
    };
  }, []);

  const handleRowFocus = useCallback((rowId: string) => {
    focusedRowIdRef.current = rowId;
    activeRowIdRef.current = rowId;
    setActiveRowId(rowId);
    selectionOwnedRef.current = true;
    setSelectionOwned(true);
    if (pendingFocusRowIdRef.current === rowId) {
      pendingFocusRowIdRef.current = null;
    }
  }, []);

  const handleRowBlur = useCallback((rowId: string) => {
    if (focusedRowIdRef.current === rowId) {
      focusedRowIdRef.current = null;
    }
    // Focus is moving programmatically to another launcher row; keep ownership intact.
    if (pendingFocusRowIdRef.current !== null && pendingFocusRowIdRef.current !== rowId) {
      return;
    }
    selectionOwnedRef.current = false;
    setSelectionOwned(false);
  }, []);

  const handleRowPointerMove = useCallback(
    (rowId: string, disabled: boolean, event: PointerEvent) => {
      if (disabled || !isMouseOrPenPointer(event)) return;
      const point = readPointerPoint(event);
      if (point && !hasPointerMoved(lastPointerRef.current, point)) return;
      if (point) lastPointerRef.current = point;
      setKeyboardNavLock(false);
      if (activeRowIdRef.current === rowId) return;
      if (selectionOwnedRef.current || focusedRowIdRef.current !== null) {
        focusRow(rowId, { scroll: false });
      } else {
        activeRowIdRef.current = rowId;
        setActiveRowId(rowId);
      }
    },
    [focusRow],
  );

  const handleControlPointerDown = useCallback(() => {
    pointerDownInsideControlRef.current = true;
  }, []);

  const handleContainerPointerDown = useCallback(() => {
    focusPane();
    const insideControl = pointerDownInsideControlRef.current;
    pointerDownInsideControlRef.current = false;
    if (insideControl) return;
    if (bgFocusFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(bgFocusFrameRef.current);
    }
    if (typeof requestAnimationFrame === "function") {
      bgFocusFrameRef.current = requestAnimationFrame(() => {
        bgFocusFrameRef.current = null;
        focusFirstEnabledRow();
      });
    } else {
      focusFirstEnabledRow();
    }
  }, [focusFirstEnabledRow, focusPane]);

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent): boolean => {
      if (!selectionOwnedRef.current || hasFocusedTextInput()) return false;
      if (event.metaKey || event.ctrlKey || event.altKey) return false;

      const rows = rowsRef.current;
      let nextRowId: string | null = null;
      if (event.key === "ArrowDown") {
        nextRowId = stepEnabledRowId(rows, activeRowIdRef.current, 1);
      } else if (event.key === "ArrowUp") {
        nextRowId = stepEnabledRowId(rows, activeRowIdRef.current, -1);
      } else if (event.key === "Home") {
        nextRowId = findFirstEnabledRowId(rows);
      } else if (event.key === "End") {
        nextRowId = findLastEnabledRowId(rows);
      }

      if (nextRowId !== null) {
        setKeyboardNavLock(true);
        focusRow(nextRowId, { scroll: true });
        event.preventDefault();
        event.stopPropagation();
        return true;
      }

      if (event.key === "Enter" && !event.shiftKey && !event.repeat) {
        const activeId = activeRowIdRef.current;
        const activeRow =
          activeId === null ? null : rows.find((row) => row.id === activeId && !row.disabled);
        if (!activeRow) return false;
        event.preventDefault();
        event.stopPropagation();
        activeRow.activate();
        return true;
      }

      return false;
    },
    [focusRow],
  );

  useOverlayKeyHandler({
    active: isInteractive,
    layer: 0,
    keys: selectionOwned ? NEW_TAB_ACTIVE_KEYS : NEW_TAB_IDLE_KEYS,
    onKeyDown: handleOverlayKeyDown,
  });

  const rowBinding = useMemo<NewTabRowBinding>(
    () => ({
      activeRowId,
      selectionOwned,
      suppressHover: keyboardNavLock,
      optionIdFor,
      registerRowNode,
      onRowFocus: handleRowFocus,
      onRowBlur: handleRowBlur,
      onRowPointerMove: handleRowPointerMove,
      onControlPointerDown: handleControlPointerDown,
    }),
    [
      activeRowId,
      selectionOwned,
      keyboardNavLock,
      optionIdFor,
      registerRowNode,
      handleRowFocus,
      handleRowBlur,
      handleRowPointerMove,
      handleControlPointerDown,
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
      onPointerDown={handleContainerPointerDown}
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
          {groups.map((group) => (
            <View key={group.id} style={styles.group}>
              {group.label ? (
                <View style={styles.groupHeader}>
                  <Text style={styles.groupLabel}>{group.label}</Text>
                  {group.accessory ? (
                    <EditProfilesButton
                      label={group.accessory.label}
                      onPress={group.accessory.run}
                      onPointerDown={handleControlPointerDown}
                    />
                  ) : null}
                </View>
              ) : null}
              {group.items.map((item) => (
                <LauncherRow key={item.id} item={item} binding={rowBinding} />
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
                    onPointerDown={handleControlPointerDown}
                  />
                ) : null}
              </View>
              {archived.agents.map((agent) => (
                <ArchivedAgentRow
                  key={agent.id}
                  agent={agent}
                  replaceTabId={tabId}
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
