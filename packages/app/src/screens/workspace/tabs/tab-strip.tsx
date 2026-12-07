import { LoadingSpinner } from "@/components/ui/loading-spinner";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type PointerEvent as RNPointerEvent,
  type ScrollView,
} from "react-native";
import Columns2 from "lucide-react-native/icons/columns-2";
import Rows2 from "lucide-react-native/icons/rows-2";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import Maximize from "lucide-react-native/icons/maximize";
import Minimize from "lucide-react-native/icons/minimize";
import Plus from "lucide-react-native/icons/plus";
import X from "lucide-react-native/icons/x";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Animated from "react-native-reanimated";
import { useTranslation } from "react-i18next";
import { SortableInlineList } from "@/components/sortable-inline-list";
import type {
  DraggableListDragHandleProps,
  DraggableRenderItemInfo,
} from "@/components/draggable-list.types";
import { isNative, isWeb } from "@/constants/platform";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useShortcutKeys } from "@/keyboard";
import { WORKSPACE_SECONDARY_HEADER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { Shortcut } from "@/components/ui/shortcut";
import { useWorkspaceTabLayout } from "@/screens/workspace/use-workspace-tab-layout";
import type {
  WorkspaceTabLayoutResult,
  WorkspaceTabPriority,
} from "@/screens/workspace/workspace-tab-layout";
import { useWorkspaceTabsScroll } from "@/screens/workspace/workspace-tabs-scroll";
import {
  WorkspaceTabIcon,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";
import { getCloseButtonTestId } from "@/screens/workspace/workspace-tab-menu";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import {
  resolveWorkspaceTabChipBackdrop,
  type WorkspaceTabRailSurface,
} from "@/screens/workspace/workspace-tab-chip-backdrop";
import { SPACING, type Theme } from "@/styles/theme";
import { RenderProfile } from "@/utils/render-profiler";
import { TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import {
  paneContentToolbarIconSize,
  paneContentToolbarTrailingPadding,
  ToolbarButton,
  ToolbarControls,
} from "@/components/ui/pane-content-toolbar";
import { smallIconButtonChromeFrameSize } from "@/components/ui/icon-button-chrome";
import {
  HorizontalScrollBoundaryShades,
  useHorizontalScrollBoundary,
} from "@/components/ui/horizontal-scroll-boundary";
import { usePostUnarchiveRevealHold } from "@/screens/workspace/post-unarchive-reveal-holds";
import type { TabLabelMeasurement, TabMeasurements } from "@/workspace/screen-model";

const DEFAULT_INLINE_ADD_BUTTON_RESERVED_WIDTH = 36;
const PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING = 2;
const PANE_SPLIT_ACTIONS_OUTER_MARGIN =
  paneContentToolbarTrailingPadding(false, "glyph") - PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING;
const PANE_SPLIT_ACTIONS_RESERVED_WIDTH =
  smallIconButtonChromeFrameSize(false) +
  PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING * 2 +
  PANE_SPLIT_ACTIONS_OUTER_MARGIN;
const PANE_MAXIMIZE_ACTION_RESERVED_WIDTH = smallIconButtonChromeFrameSize(false) + 1;
const EXIT_FOCUS_MODE_RESERVED_WIDTH = smallIconButtonChromeFrameSize(false) + SPACING[0.5] * 2 + 1;
// Chip geometry. `layoutMetrics` measures tabs from these same numbers, so a chip that changes
// shape without changing them mis-measures and drops the row into the overflow-scroll fallback at
// the wrong width. Keep them together.
// Tabs and the adjacent New Tab trigger are one control family. Keep their outer box and corner
// token identical; only their horizontal sizing differs (content-width chip versus square icon).
const TAB_CHIP_HORIZONTAL_PADDING = 8;
const TAB_CHIP_GAP = 4;
const TAB_ROW_PADDING_HORIZONTAL = 4;
const TAB_ICON_WIDTH = 14;
const TAB_CONTENT_GAP = 4;
const TAB_DROP_INDICATOR_WIDTH = 4;
const TAB_MODIFIED_DOT_SIZE = 8;
// The tab rail only renders in the wide layout, so the device alone picks its glyph size.
const TAB_RAIL_GLYPH_SIZE = paneContentToolbarIconSize(false);
const TAB_MIN_WIDTH = 64;
const TAB_MAX_WIDTH = 160;
const TOUCH_ACTIVE_TAB_MAX_WIDTH = 240;
const TAB_CLOSE_BUTTON_RESERVED_WIDTH = 0;
const TAB_LABEL_LAYOUT_ALLOWANCE = 4;

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedX = withUnistyles(X);
const ThemedPlus = withUnistyles(Plus);
const ThemedColumns2 = withUnistyles(Columns2);
const ThemedRows2 = withUnistyles(Rows2);
const ThemedEllipsis = withUnistyles(Ellipsis);
const ThemedMaximize = withUnistyles(Maximize);
const ThemedMinimize = withUnistyles(Minimize);
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const extraMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });

function TabLabelMeasurement({
  tabKey,
  label,
  onMeasure,
}: {
  tabKey: string;
  label: string;
  onMeasure: (tabKey: string, label: string, event: LayoutChangeEvent) => void;
}) {
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => onMeasure(tabKey, label, event),
    [label, onMeasure, tabKey],
  );

  return (
    <Text
      style={[styles.tabLabel, styles.tabLabelMeasurement]}
      numberOfLines={1}
      onLayout={handleLayout}
    >
      {label}
    </Text>
  );
}

function WorkspaceNewTabButton({
  renderMenu,
  shortcutKeys,
  placement,
}: {
  renderMenu: () => ReactNode;
  shortcutKeys: ShortcutKey[][] | null;
  placement: "inline" | "toolbar";
}) {
  const { t } = useTranslation();
  const tooltipText = t("workspace.tabs.actions.newTab");
  const menu = (
    <DropdownMenu>
      <ToolbarButton
        kind="menu"
        label={tooltipText}
        shortcut={shortcutKeys}
        testID="workspace-new-tab-button"
        style={placement === "inline" ? styles.inlineNewTabButton : undefined}
      >
        <ThemedPlus size={TAB_RAIL_GLYPH_SIZE} uniProps={extraMutedColorMapping} />
      </ToolbarButton>
      {renderMenu()}
    </DropdownMenu>
  );

  return placement === "inline" ? <View style={styles.inlineAddButton}>{menu}</View> : menu;
}

function WorkspacePaneToolbarActions({
  renderNewTabMenu,
  showNewTabButton,
  showSplitActions,
  showMaximizeAction,
  paneMaximized,
  newTabShortcutKeys,
  onSplitRight,
  onSplitDown,
  onTogglePaneMaximized,
}: {
  renderNewTabMenu: () => ReactNode;
  showNewTabButton: boolean;
  showSplitActions: boolean;
  showMaximizeAction: boolean;
  paneMaximized: boolean;
  newTabShortcutKeys: ShortcutKey[][] | null;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onTogglePaneMaximized?: () => void;
}) {
  const { t } = useTranslation();
  const splitRightKeys = useShortcutKeys("paseo/workspace.pane.split.right");
  const splitDownKeys = useShortcutKeys("paseo/workspace.pane.split.down");
  const splitActionsVisible = showSplitActions && Boolean(onSplitRight && onSplitDown);
  const splitRightLeading = useMemo(
    () => <ThemedColumns2 size={TAB_RAIL_GLYPH_SIZE} uniProps={extraMutedColorMapping} />,
    [],
  );
  const splitDownLeading = useMemo(
    () => <ThemedRows2 size={TAB_RAIL_GLYPH_SIZE} uniProps={extraMutedColorMapping} />,
    [],
  );
  const splitRightTrailing = useMemo(
    () => (splitRightKeys ? <Shortcut chord={splitRightKeys} /> : null),
    [splitRightKeys],
  );
  const splitDownTrailing = useMemo(
    () => (splitDownKeys ? <Shortcut chord={splitDownKeys} /> : null),
    [splitDownKeys],
  );
  const maximizeActionVisible = showMaximizeAction && Boolean(onTogglePaneMaximized);
  if (!showNewTabButton && !splitActionsVisible && !maximizeActionVisible) return null;

  return (
    <ToolbarControls style={styles.paneSplitActions}>
      {showNewTabButton ? (
        <WorkspaceNewTabButton
          renderMenu={renderNewTabMenu}
          placement="toolbar"
          shortcutKeys={newTabShortcutKeys}
        />
      ) : null}
      {maximizeActionVisible && onTogglePaneMaximized ? (
        <ToolbarButton
          label={t(
            paneMaximized
              ? "workspace.tabs.actions.restorePane"
              : "workspace.tabs.actions.maximizePane",
          )}
          selected={paneMaximized}
          testID={paneMaximized ? "workspace-restore-pane" : "workspace-maximize-pane"}
          onPress={onTogglePaneMaximized}
        >
          {paneMaximized ? (
            <ThemedMinimize size={TAB_RAIL_GLYPH_SIZE} uniProps={extraMutedColorMapping} />
          ) : (
            <ThemedMaximize size={TAB_RAIL_GLYPH_SIZE} uniProps={extraMutedColorMapping} />
          )}
        </ToolbarButton>
      ) : null}
      {splitActionsVisible && onSplitRight && onSplitDown ? (
        <DropdownMenu>
          <ToolbarButton
            kind="menu"
            label={t("workspace.git.actions.moreActions")}
            testID="workspace-split-pane-menu"
          >
            <ThemedEllipsis size={TAB_RAIL_GLYPH_SIZE} uniProps={extraMutedColorMapping} />
          </ToolbarButton>
          <DropdownMenuContent
            side="bottom"
            align="end"
            offset={4}
            width={220}
            testID="workspace-split-pane-menu-content"
          >
            <DropdownMenuItem
              leading={splitRightLeading}
              trailing={splitRightTrailing}
              testID="workspace-split-pane-right"
              onSelect={onSplitRight}
            >
              {t("workspace.tabs.actions.splitRight")}
            </DropdownMenuItem>
            <DropdownMenuItem
              leading={splitDownLeading}
              trailing={splitDownTrailing}
              testID="workspace-split-pane-down"
              onSelect={onSplitDown}
            >
              {t("workspace.tabs.actions.splitDown")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </ToolbarControls>
  );
}

function WorkspaceExitFocusModeButton({
  visible,
  onPress,
}: {
  visible: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const focusModeKeys = useShortcutKeys("paseo/workspace.focus.toggle");
  if (!visible) {
    return null;
  }

  return (
    <View style={styles.exitFocusModeSlot}>
      <ToolbarButton
        label={t("workspace.tabs.actions.exitFocusMode")}
        shortcut={focusModeKeys}
        testID="workspace-exit-focus-mode"
        onPress={onPress}
      >
        <ThemedX size={TAB_RAIL_GLYPH_SIZE} uniProps={mutedColorMapping} />
      </ToolbarButton>
    </View>
  );
}

export interface TabStripItem {
  tab: WorkspaceTabDescriptor;
  presentation: WorkspaceTabPresentation;
  /** The chip's accessible name, and its tooltip text when there is no richer body. */
  name: string;
  isActive: boolean;
  isClosing: boolean;
}

export interface TabMenuContext {
  name: string;
  index: number;
  tabCount: number;
  /** For a menu row that covers the tab without the pointer leaving it. */
  dismissHover: () => void;
}

function tabKeyExtractor(item: TabStripItem) {
  return `${item.tab.key}:${item.tab.kind}`;
}

interface WorkspaceTabLabel {
  key: string;
  label: string;
  modified: boolean;
}

interface WorkspaceTabTrackSnapshot {
  signature: string;
  tabs: TabStripItem[];
  labels: WorkspaceTabLabel[];
  labelWidths: number[];
}

function workspaceTabLabelSignature(labels: WorkspaceTabLabel[]): string {
  return JSON.stringify(labels);
}

function completeWorkspaceTabLabelWidths(
  labels: WorkspaceTabLabel[],
  measurements: Map<string, TabLabelMeasurement>,
): number[] | null {
  const widths: number[] = [];
  for (const { key, label, modified } of labels) {
    const measurement = measurements.get(key);
    if (!measurement || measurement.label !== label || measurement.width <= 0) {
      return null;
    }
    // The modified dot sits in the content row, so a modified tab needs that much more width
    // before its label starts truncating.
    const modifiedAllowance = modified ? TAB_CONTENT_GAP + TAB_MODIFIED_DOT_SIZE : 0;
    widths.push(measurement.width + TAB_LABEL_LAYOUT_ALLOWANCE + modifiedAllowance);
  }
  return widths;
}

function sameWidths(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((width, index) => width === right[index]);
}

export interface TabStripProps {
  tabs: TabStripItem[];
  /** Keys of tabs that are on their way, so their measurements are kept for them. */
  pendingTabKeys?: readonly string[];
  /** Label widths that outlive the strip, so it lays out on its first frame when it mounts again. */
  measurements: TabMeasurements;
  /** The surface the strip paints. */
  rail?: WorkspaceTabRailSurface;
  /** Names the pane a dragged tab comes from. */
  paneId?: string;
  isFocused?: boolean;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => Promise<void> | void;
  onReorder: (tabIds: string[]) => void;
  /** The tab's context menu content. */
  renderMenu: (tab: WorkspaceTabDescriptor, context: TabMenuContext) => ReactNode;
  /** A richer tooltip body than the tab's name, or null to show the name. */
  renderTooltip?: (tab: WorkspaceTabDescriptor, name: string) => ReactNode;
  renderNewTabMenu: () => ReactNode;
  externalDndContext?: boolean;
  activeDragTabId?: string | null;
  tabDropPreviewIndex?: number | null;
  showPaneSplitActions?: boolean;
  showPaneMaximizeAction?: boolean;
  paneMaximized?: boolean;
  onTogglePaneMaximized?: () => void;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  focusModeEnabled: boolean;
  onExitFocusMode: () => void;
  /** The width the rail is laid out in, known before the first layout so there is no `onLayout` pass. */
  availableWidth: number;
}

const NO_TAB_KEYS: readonly string[] = [];
const NO_TABS: TabStripItem[] = [];

function getFallbackTabLabel(
  tab: WorkspaceTabDescriptor,
  labels: {
    newTab: string;
    newAgent: string;
    setup: string;
    terminal: string;
    agent: string;
    changes: string;
    files: string;
    pullRequest: string;
  },
): string {
  if (tab.target.kind === "new_tab") {
    return labels.newTab;
  }
  if (tab.target.kind === "draft") {
    return labels.newAgent;
  }
  if (tab.target.kind === "setup") {
    return labels.setup;
  }
  if (tab.target.kind === "terminal") {
    return labels.terminal;
  }
  if (tab.target.kind === "file") {
    return tab.target.path.split("/").findLast(Boolean) ?? tab.target.path;
  }
  if (tab.target.kind === "working_diff" || tab.target.kind === "changes_tree") {
    return labels.changes;
  }
  if (tab.target.kind === "files") {
    return labels.files;
  }
  if (tab.target.kind === "pull_request") {
    return labels.pullRequest;
  }
  return labels.agent;
}

function useMiddleClickClose(onClose: () => void) {
  const ref = useRef<View>(null);

  useEffect(() => {
    if (isNative) return;
    const node = ref.current as unknown as HTMLElement | null;
    if (!node) return;

    function handleMouseUp(event: MouseEvent) {
      // Chromium can paste the Linux primary selection after auxclick moves focus.
      if (event.button === 1) {
        event.preventDefault();
      }
    }

    function handleAuxClick(event: MouseEvent) {
      if (event.button === 1) {
        event.preventDefault();
        onClose();
      }
    }

    node.addEventListener("mouseup", handleMouseUp);
    node.addEventListener("auxclick", handleAuxClick);
    return () => {
      node.removeEventListener("mouseup", handleMouseUp);
      node.removeEventListener("auxclick", handleAuxClick);
    };
  }, [onClose]);

  return ref;
}

function TabHandleContent({
  presentation,
  isHighlighted,
  showLabel,
  backdrop,
  tabLabelSkeletonStyle,
  tabLabelStyle,
  modifiedTestId,
}: {
  presentation: WorkspaceTabPresentation;
  isHighlighted: boolean;
  showLabel: boolean;
  backdrop: SurfaceBackdrop;
  tabLabelSkeletonStyle: React.ComponentProps<typeof View>["style"];
  tabLabelStyle: React.ComponentProps<typeof Text>["style"];
  modifiedTestId: string;
}) {
  const { t } = useTranslation();
  const tabHandleDataSet = useMemo(
    () => ({ statusBucket: presentation.statusBucket ?? "none" }),
    [presentation.statusBucket],
  );

  return (
    <View style={styles.tabHandle} dataSet={tabHandleDataSet}>
      <View style={styles.tabIcon}>
        <WorkspaceTabIcon presentation={presentation} active={isHighlighted} backdrop={backdrop} />
      </View>
      {showLabel && presentation.titleState === "loading" ? (
        <View style={tabLabelSkeletonStyle} />
      ) : null}
      {showLabel && presentation.titleState !== "loading" ? (
        <Text style={tabLabelStyle} selectable={false} numberOfLines={1} ellipsizeMode="tail">
          {presentation.label}
        </Text>
      ) : null}
      {/* The dot is a laid-out sibling of the label, not an overlay, so a truncated label ends
          before it instead of running underneath it. */}
      {presentation.modified ? (
        <View
          style={styles.tabModifiedDot}
          accessibilityLabel={t("workspace.tabs.modified")}
          testID={modifiedTestId}
        />
      ) : null}
    </View>
  );
}

interface TabPointer {
  x: number;
  y: number;
}
const TabRowHover = createContext<{
  pointer: React.RefObject<TabPointer | null>;
  tabCount: number;
} | null>(null);

function TabChip({
  tab,
  index,
  tabCount,
  isActive,
  isDragging,
  isFocused,
  resolvedTabWidth,
  showLabel,
  showCloseButton,
  rail,
  isClosingTab,
  presentation,
  name,
  onSelect,
  onClose,
  renderMenu,
  renderTooltip,
  dragHandleProps,
}: {
  tab: WorkspaceTabDescriptor;
  index: number;
  tabCount: number;
  isActive: boolean;
  isDragging: boolean;
  isFocused: boolean;
  resolvedTabWidth: number;
  showLabel: boolean;
  showCloseButton: boolean;
  /** The surface the row paints, so chip fills and their knockouts match the host. */
  rail: WorkspaceTabRailSurface;
  isClosingTab: boolean;
  presentation: WorkspaceTabPresentation;
  name: string;
  onSelect: TabStripProps["onSelect"];
  onClose: TabStripProps["onClose"];
  renderMenu: TabStripProps["renderMenu"];
  renderTooltip: TabStripProps["renderTooltip"];
  dragHandleProps: DraggableListDragHandleProps | undefined;
}) {
  const { t } = useTranslation();
  const middleClickRef = useMiddleClickClose(
    useCallback(() => void onClose(tab.tabId), [onClose, tab.tabId]),
  );
  const revealsWithoutHover = useRevealsWithoutHover();
  const [hovered, setHovered] = useState(false);
  const rowHover = useContext(TabRowHover);
  // An async close can move a different chip under a still pointer without a
  // pointerenter. Check the actual hit target so a covering menu wins too.
  useLayoutEffect(() => {
    const point = rowHover?.pointer.current;
    const node = middleClickRef.current as unknown as HTMLElement | null;
    if (!point || !node) return;
    setHovered(node.contains(node.ownerDocument.elementFromPoint(point.x, point.y)));
  }, [middleClickRef, rowHover]);

  // An active tab in a pane that does not have focus stays legible but quiet: it keeps the fill of
  // a hovered chip and the muted label, so only one chip in the window reads as the live one.
  const isActiveFocused = isActive && isFocused;
  const isHighlighted = isActiveFocused || hovered;
  const isFilled = isActive || hovered;
  const chipBackdrop: SurfaceBackdrop = resolveWorkspaceTabChipBackdrop({
    rail,
    isActiveFocused,
    isFilled,
  });
  const showCloseControl = showCloseButton && (hovered || revealsWithoutHover || isClosingTab);
  const closeButtonDragBlockers = isWeb
    ? ({
        onPointerDown: (event: { stopPropagation?: () => void }) => {
          event.stopPropagation?.();
        },
        onMouseDown: (event: { stopPropagation?: () => void }) => {
          event.stopPropagation?.();
        },
      } as const)
    : undefined;

  const tabChipStyle = useCallback(
    () => [
      styles.tab,
      isFilled && styles.tabFill(chipBackdrop),
      isWeb && isDragging && ({ cursor: "grabbing" } as object),
      {
        minWidth: resolvedTabWidth,
        width: resolvedTabWidth,
        maxWidth: resolvedTabWidth,
      },
    ],
    [chipBackdrop, isDragging, isFilled, resolvedTabWidth],
  );

  const handleTabPointerEnter = useCallback(() => {
    setHovered(true);
  }, []);

  const handleTabPointerLeave = useCallback(() => {
    setHovered(false);
  }, []);

  const handleSelect = useCallback(() => {
    onSelect(tab.tabId);
  }, [onSelect, tab.tabId]);

  const handleCloseButtonPressIn = useCallback((event: { stopPropagation?: () => void }) => {
    event.stopPropagation?.();
  }, []);

  const handleCloseButtonPress = useCallback(
    (event: { stopPropagation?: () => void }) => {
      event.stopPropagation?.();
      void onClose(tab.tabId);
    },
    [onClose, tab.tabId],
  );

  // A dialog opened from the menu covers the chip and closes without a pointer-leave, so
  // the chip would keep its hover state and its close control after the dialog.
  const dismissHover = useCallback(() => {
    setHovered(false);
  }, []);

  const tabAccessibilityState = useMemo(() => ({ selected: isActive }), [isActive]);
  const testIdentity =
    tab.target.kind === "new_tab" ? tab.tabId : buildDeterministicWorkspaceTabId(tab.target);
  const tabLabelSkeletonStyle = styles.tabLabelSkeleton;
  const tabLabelStyle = useMemo(
    () => [styles.tabLabel, isHighlighted && styles.tabLabelActive],
    [isHighlighted],
  );

  return (
    <View
      ref={middleClickRef}
      style={styles.tabHoverFrame}
      onPointerEnter={handleTabPointerEnter}
      onPointerLeave={handleTabPointerLeave}
    >
      <ContextMenu key={tab.key}>
        <Tooltip delayDuration={400} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild triggerRefProp="triggerRef">
            <ContextMenuTrigger
              {...(dragHandleProps?.attributes as object | undefined)}
              {...(dragHandleProps?.listeners as object | undefined)}
              testID={`workspace-tab-${testIdentity}`}
              triggerRef={dragHandleProps?.setActivatorNodeRef as unknown as undefined}
              style={tabChipStyle}
              onPress={handleSelect}
              accessibilityRole="button"
              accessibilityLabel={name}
              accessibilityState={tabAccessibilityState}
              aria-selected={isActive}
            >
              <TabHandleContent
                presentation={presentation}
                isHighlighted={isHighlighted}
                showLabel={showLabel}
                backdrop={chipBackdrop}
                tabLabelSkeletonStyle={tabLabelSkeletonStyle}
                tabLabelStyle={tabLabelStyle}
                modifiedTestId={`workspace-tab-modified-${testIdentity}`}
              />
            </ContextMenuTrigger>
          </TooltipTrigger>
          <TooltipContent
            side="bottom"
            align="center"
            offset={8}
            maxWidth={720}
            testID={`workspace-tab-tooltip-${testIdentity}`}
          >
            {renderTooltip?.(tab, name) ?? <Text style={styles.newTabTooltipText}>{name}</Text>}
          </TooltipContent>
        </Tooltip>

        {showCloseButton ? (
          <View
            pointerEvents={showCloseControl ? "box-none" : "none"}
            style={[
              styles.tabTrailingOverlay,
              showCloseControl ? styles.tabTrailingOverlayShown : styles.tabTrailingOverlayHidden,
            ]}
          >
            <TrailingActionScrim backdrop={chipBackdrop} />
            <Pressable
              {...(closeButtonDragBlockers as object | undefined)}
              testID={getCloseButtonTestId(tab)}
              accessibilityRole="button"
              accessibilityLabel={t("workspace.tabs.menu.close")}
              disabled={isClosingTab}
              onPressIn={handleCloseButtonPressIn}
              onPress={handleCloseButtonPress}
              style={styles.tabCloseButton}
            >
              {({ hovered: closeHovered, pressed }) => {
                const highlighted = closeHovered || pressed;
                if (isClosingTab) {
                  return (
                    <ThemedLoadingSpinner
                      size={12}
                      uniProps={highlighted ? foregroundColorMapping : mutedColorMapping}
                    />
                  );
                }
                return (
                  <ThemedX
                    size={12}
                    uniProps={highlighted ? foregroundColorMapping : mutedColorMapping}
                  />
                );
              }}
            </Pressable>
          </View>
        ) : null}

        {renderMenu(tab, { index, tabCount, dismissHover, name })}
      </ContextMenu>
    </View>
  );
}

function buildWorkspaceTabLayoutMetrics(input: {
  focusModeEnabled: boolean;
  showPaneSplitActions: boolean;
  showPaneMaximizeAction: boolean;
}) {
  return {
    rowHorizontalInset: 0,
    actionsReservedWidth: Math.max(
      0,
      DEFAULT_INLINE_ADD_BUTTON_RESERVED_WIDTH +
        (input.focusModeEnabled ? EXIT_FOCUS_MODE_RESERVED_WIDTH : 0) +
        (input.showPaneSplitActions ? PANE_SPLIT_ACTIONS_RESERVED_WIDTH : 0) +
        (input.showPaneMaximizeAction ? PANE_MAXIMIZE_ACTION_RESERVED_WIDTH : 0),
    ),
    rowPaddingHorizontal: TAB_ROW_PADDING_HORIZONTAL,
    tabGap: TAB_CHIP_GAP,
    minTabWidth: TAB_MIN_WIDTH,
    maxTabWidth: TAB_MAX_WIDTH,
    tabIconWidth: TAB_ICON_WIDTH,
    tabContentGap: TAB_CONTENT_GAP,
    tabHorizontalPadding: TAB_CHIP_HORIZONTAL_PADDING,
    closeButtonWidth: TAB_CLOSE_BUTTON_RESERVED_WIDTH,
  };
}

function useTabLabelMeasurements(
  tabMeasurements: TabMeasurements,
  expectedTabKeys: ReadonlySet<string>,
) {
  const [labelMeasurements, setLabelMeasurements] = useState(() => tabMeasurements.read());

  useEffect(() => {
    setLabelMeasurements((current) => {
      const removedKeys = [...current.keys()].filter((key) => !expectedTabKeys.has(key));
      if (removedKeys.length === 0) {
        return current;
      }
      const next = new Map(current);
      for (const key of removedKeys) {
        next.delete(key);
      }
      return next;
    });
  }, [expectedTabKeys]);

  const handleTabLabelLayout = useCallback(
    (key: string, label: string, event: LayoutChangeEvent) => {
      const width = Math.ceil(event.nativeEvent.layout.width);
      if (width <= 0) {
        return;
      }
      tabMeasurements.record(key, { label, width });
      setLabelMeasurements((current) => {
        const measurement = current.get(key);
        if (measurement?.label === label && measurement.width === width) {
          return current;
        }
        const next = new Map(current);
        next.set(key, { label, width });
        return next;
      });
    },
    [tabMeasurements],
  );

  return { labelMeasurements, handleTabLabelLayout };
}

function useWorkspaceTabTrackSnapshot(input: {
  tabs: TabStripItem[];
  tabLabels: WorkspaceTabLabel[];
  tabLabelSignature: string;
  tabsContainerWidth: number;
  labelMeasurements: Map<string, TabLabelMeasurement>;
}): WorkspaceTabTrackSnapshot | null {
  const { tabs, tabLabels, tabLabelSignature, tabsContainerWidth, labelMeasurements } = input;
  const [retainedTrackSnapshot, setRetainedTrackSnapshot] =
    useState<WorkspaceTabTrackSnapshot | null>(null);

  const measuredLabelWidths = useMemo(
    () =>
      tabsContainerWidth > 0 ? completeWorkspaceTabLabelWidths(tabLabels, labelMeasurements) : null,
    [labelMeasurements, tabLabels, tabsContainerWidth],
  );
  const synchronousTrackSnapshot = useMemo<WorkspaceTabTrackSnapshot | null>(() => {
    if (!measuredLabelWidths) {
      return null;
    }
    return {
      signature: tabLabelSignature,
      tabs,
      labels: tabLabels,
      labelWidths: measuredLabelWidths,
    };
  }, [measuredLabelWidths, tabLabelSignature, tabLabels, tabs]);

  useLayoutEffect(() => {
    if (!synchronousTrackSnapshot) {
      return;
    }
    setRetainedTrackSnapshot((current) => {
      if (
        current?.signature === synchronousTrackSnapshot.signature &&
        sameWidths(current.labelWidths, synchronousTrackSnapshot.labelWidths)
      ) {
        return current;
      }
      return synchronousTrackSnapshot;
    });
  }, [synchronousTrackSnapshot]);

  return synchronousTrackSnapshot ?? retainedTrackSnapshot;
}

export function TabStrip({
  tabs,
  pendingTabKeys = NO_TAB_KEYS,
  measurements,
  rail = "surface",
  paneId,
  isFocused = false,
  onSelect,
  onClose,
  onReorder,
  renderMenu,
  renderTooltip,
  renderNewTabMenu,
  externalDndContext = false,
  activeDragTabId = null,
  tabDropPreviewIndex = null,
  showPaneSplitActions = false,
  showPaneMaximizeAction = false,
  paneMaximized = false,
  onTogglePaneMaximized,
  onSplitRight,
  onSplitDown,
  focusModeEnabled,
  onExitFocusMode,
  availableWidth: tabsContainerWidth,
}: TabStripProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const newTabKeys = useShortcutKeys("paseo/workspace.tab.menu.open");
  const tabScrollBoundary = useHorizontalScrollBoundary();
  const { onContentSizeChange } = tabScrollBoundary;
  const expectedTabKeys = useMemo(
    () => new Set([...tabs.map((item) => item.tab.key), ...pendingTabKeys]),
    [pendingTabKeys, tabs],
  );
  usePostUnarchiveRevealHold(pendingTabKeys.length > 0);
  const { labelMeasurements, handleTabLabelLayout } = useTabLabelMeasurements(
    measurements,
    expectedTabKeys,
  );

  const layoutMetrics = useMemo(
    () =>
      buildWorkspaceTabLayoutMetrics({
        focusModeEnabled,
        showPaneSplitActions,
        showPaneMaximizeAction,
      }),
    [focusModeEnabled, showPaneMaximizeAction, showPaneSplitActions],
  );

  const fallbackTabLabels = useMemo(
    () => ({
      newTab: t("workspace.tabs.actions.newTab"),
      newAgent: t("workspace.tabs.fallback.newAgent"),
      setup: t("workspace.tabs.fallback.setup"),
      terminal: t("workspace.tabs.fallback.terminal"),
      agent: t("workspace.tabs.fallback.agent"),
      changes: t("panels.diff.changesLabel"),
      files: t("panels.files.label"),
      pullRequest: t("panels.pullRequest.label"),
    }),
    [t],
  );
  const tabLabels = useMemo(
    () =>
      tabs.map((tab) => {
        const label =
          tab.presentation.titleState === "loading"
            ? getFallbackTabLabel(tab.tab, fallbackTabLabels)
            : tab.presentation.label;
        return { key: tab.tab.key, label, modified: tab.presentation.modified };
      }),
    [fallbackTabLabels, tabs],
  );
  const tabLabelSignature = useMemo(() => workspaceTabLabelSignature(tabLabels), [tabLabels]);
  const trackSnapshot = useWorkspaceTabTrackSnapshot({
    tabs,
    tabLabels,
    tabLabelSignature,
    tabsContainerWidth,
    labelMeasurements,
  });
  usePostUnarchiveRevealHold(tabs.length > 0 && trackSnapshot?.signature !== tabLabelSignature);

  const displayedTabs = useMemo(() => {
    if (!trackSnapshot) {
      return NO_TABS;
    }
    const currentTabs = new Map(
      tabs.map((tab, index) => [tab.tab.key, { tab, label: tabLabels[index]?.label }]),
    );
    return trackSnapshot.tabs.map((snapshotTab, index) => {
      const current = currentTabs.get(snapshotTab.tab.key);
      return current?.label === trackSnapshot.labels[index]?.label ? current.tab : snapshotTab;
    });
  }, [tabLabels, tabs, trackSnapshot]);

  const { activeTab, activeTabKey, prioritizeActiveTab } = useMemo(
    () => resolveActiveTabFocus(displayedTabs, isCompact),
    [displayedTabs, isCompact],
  );
  const { layout } = useWorkspaceTabLayout({
    activeTab,
    tabLabelWidths: trackSnapshot?.labelWidths ?? [],
    viewportWidthOverride: tabsContainerWidth > 0 ? tabsContainerWidth : null,
    metrics: layoutMetrics,
    compact: isCompact,
  });
  const tabsScrollRef = useWorkspaceTabsScroll(
    layout.requiresHorizontalScrollFallback,
    activeTabKey,
  );

  // A scroll view keeps its offset when its content shrinks under the viewport, so a row that
  // stops scrolling would leave the tabs it had panned past out of view with no way back.
  useEffect(() => {
    if (!layout.requiresHorizontalScrollFallback) {
      tabsScrollRef.current?.scrollTo({ x: 0, animated: false });
    }
  }, [layout.requiresHorizontalScrollFallback, tabsScrollRef]);

  const handleTabsContentSizeChange = useActiveTabReveal({
    activeTab,
    layout,
    prioritizeActiveTab,
    tabsContainerWidth,
    tabsScrollRef,
    onContentSizeChange,
  });

  const handleDragEnd = useCallback(
    (nextTabs: TabStripItem[]) => {
      onReorder(nextTabs.map((item) => item.tab.tabId));
    },
    [onReorder],
  );

  const getTabDragData = useMemo(() => {
    if (!paneId) return undefined;
    return (tab: TabStripItem) => ({
      kind: "workspace-tab" as const,
      paneId,
      tabId: tab.tab.tabId,
    });
  }, [paneId]);

  const onSidebar = rail === "sidebar";

  const renderTab = useCallback(
    ({ item, index, dragHandleProps, isActive }: DraggableRenderItemInfo<TabStripItem>) => {
      const shouldShowCloseButton =
        layout.closeButtonPolicy === "all" && item.presentation.showCloseButton;
      const layoutItem = layout.items[index] ?? null;
      const resolvedTabWidth = layoutItem?.width ?? 150;
      const showLabel = layoutItem?.showLabel ?? true;
      const showDropIndicatorBefore = activeDragTabId !== null && tabDropPreviewIndex === index;
      const showDropIndicatorAfter =
        activeDragTabId !== null &&
        tabDropPreviewIndex === displayedTabs.length &&
        index === displayedTabs.length - 1;

      return (
        <TabSlot
          key={`${item.tab.key}:${item.tab.kind}`}
          item={item}
          isFocused={isFocused}
          isDragging={isActive}
          index={index}
          tabCount={displayedTabs.length}
          resolvedTabWidth={resolvedTabWidth}
          showLabel={showLabel}
          showCloseButton={shouldShowCloseButton}
          rail={rail}
          onSelect={onSelect}
          onClose={onClose}
          renderMenu={renderMenu}
          renderTooltip={renderTooltip}
          dragHandleProps={dragHandleProps}
          showDropIndicatorBefore={showDropIndicatorBefore}
          showDropIndicatorAfter={showDropIndicatorAfter}
        />
      );
    },
    [
      activeDragTabId,
      isFocused,
      layout.closeButtonPolicy,
      layout.items,
      onClose,
      onSelect,
      rail,
      renderMenu,
      renderTooltip,
      tabDropPreviewIndex,
      displayedTabs.length,
    ],
  );

  const tabsScrollStyle = useMemo(
    () => [
      styles.tabsScroll,
      layout.requiresHorizontalScrollFallback
        ? styles.tabsScrollOverflow
        : styles.tabsScrollFitContent,
    ],
    [layout.requiresHorizontalScrollFallback],
  );

  const pointer = useRef<TabPointer | null>(null);
  // Moving the pointer only updates the ref. Notify chips when the visible
  // tab count changes, after the measurement snapshot has caught up.
  const rowHover = useMemo(
    () => ({ pointer, tabCount: displayedTabs.length }),
    [displayedTabs.length],
  );
  const recordPointer = useCallback(({ nativeEvent }: RNPointerEvent) => {
    if (!isWeb) return;
    pointer.current =
      nativeEvent.pointerType === "touch"
        ? null
        : { x: nativeEvent.clientX, y: nativeEvent.clientY };
  }, []);
  const clearPointer = useCallback(() => {
    pointer.current = null;
  }, []);
  useEffect(() => {
    if (!isWeb) return;
    window.addEventListener("blur", clearPointer);
    return () => window.removeEventListener("blur", clearPointer);
  }, [clearPointer]);

  const row = (
    <View
      style={[styles.tabsContainer, onSidebar && styles.tabsContainerSidebar]}
      testID="workspace-tabs-row"
      onPointerMove={recordPointer}
      onPointerDown={recordPointer}
      onPointerLeave={clearPointer}
    >
      <View
        style={styles.tabLabelMeasurements}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {tabLabels.map(({ key, label }) => (
          <TabLabelMeasurement
            key={`${key}:${label}`}
            tabKey={key}
            label={label}
            onMeasure={handleTabLabelLayout}
          />
        ))}
      </View>
      <WorkspaceExitFocusModeButton visible={focusModeEnabled} onPress={onExitFocusMode} />
      <View style={styles.tabsScrollContainer}>
        <Animated.ScrollView
          ref={tabsScrollRef}
          horizontal
          scrollEnabled={layout.requiresHorizontalScrollFallback}
          testID="workspace-tabs-scroll"
          style={tabsScrollStyle}
          contentContainerStyle={styles.tabsContent}
          showsHorizontalScrollIndicator={false}
          onLayout={tabScrollBoundary.onLayout}
          onContentSizeChange={handleTabsContentSizeChange}
          onScroll={tabScrollBoundary.onScroll}
          scrollEventThrottle={16}
        >
          <SortableInlineList
            data={displayedTabs}
            keyExtractor={tabKeyExtractor}
            useDragHandle
            disabled={!externalDndContext && displayedTabs.length < 2}
            onDragEnd={handleDragEnd}
            externalDndContext={externalDndContext}
            activeId={activeDragTabId}
            getItemData={getTabDragData}
            renderItem={renderTab}
          />
          {!layout.requiresHorizontalScrollFallback ? (
            <WorkspaceNewTabButton
              renderMenu={renderNewTabMenu}
              placement="inline"
              shortcutKeys={newTabKeys}
            />
          ) : null}
        </Animated.ScrollView>
        <HorizontalScrollBoundaryShades
          visible={layout.requiresHorizontalScrollFallback}
          backdrop={rail}
          testIDPrefix="workspace-tabs-scroll-shade"
          leftStyle={tabScrollBoundary.leftShadeStyle}
          rightStyle={tabScrollBoundary.rightShadeStyle}
        />
      </View>
      <WorkspacePaneToolbarActions
        renderNewTabMenu={renderNewTabMenu}
        showNewTabButton={layout.requiresHorizontalScrollFallback}
        showSplitActions={showPaneSplitActions}
        showMaximizeAction={showPaneMaximizeAction}
        paneMaximized={paneMaximized}
        newTabShortcutKeys={newTabKeys}
        onSplitRight={onSplitRight}
        onSplitDown={onSplitDown}
        onTogglePaneMaximized={onTogglePaneMaximized}
      />
    </View>
  );

  return (
    <RenderProfile id="TabStrip">
      <TabRowHover.Provider value={rowHover}>{row}</TabRowHover.Provider>
    </RenderProfile>
  );
}

function resolveActiveTabFocus(displayedTabs: TabStripItem[], isCompact: boolean) {
  const prioritizeActiveTab = isNative && !isCompact;
  const activeTabIndex = displayedTabs.findIndex((item) => item.isActive);
  const activeTab: WorkspaceTabPriority | null =
    prioritizeActiveTab && activeTabIndex >= 0
      ? { index: activeTabIndex, maxWidth: TOUCH_ACTIVE_TAB_MAX_WIDTH }
      : null;
  const activeTabKey = activeTabIndex >= 0 ? tabKeyExtractor(displayedTabs[activeTabIndex]!) : null;
  return { activeTab, activeTabKey, prioritizeActiveTab };
}

function useActiveTabReveal({
  activeTab,
  layout,
  prioritizeActiveTab,
  tabsContainerWidth,
  tabsScrollRef,
  onContentSizeChange,
}: {
  activeTab: WorkspaceTabPriority | null;
  layout: WorkspaceTabLayoutResult;
  prioritizeActiveTab: boolean;
  tabsContainerWidth: number;
  tabsScrollRef: RefObject<ScrollView | null>;
  onContentSizeChange: (width: number) => void;
}) {
  const activeTabOffset = useMemo(() => {
    if (!activeTab) return 0;
    return layout.items
      .slice(0, activeTab.index)
      .reduce((offset, item) => offset + item.width + TAB_CHIP_GAP, 0);
  }, [activeTab, layout.items]);
  const revealActiveTab = useCallback(() => {
    if (!prioritizeActiveTab || tabsContainerWidth <= 0) return;
    const x = layout.requiresHorizontalScrollFallback ? activeTabOffset : 0;
    tabsScrollRef.current?.scrollTo({ x, animated: false });
  }, [
    activeTabOffset,
    layout.requiresHorizontalScrollFallback,
    prioritizeActiveTab,
    tabsContainerWidth,
    tabsScrollRef,
  ]);
  useEffect(() => {
    revealActiveTab();
  }, [revealActiveTab]);
  return useCallback(
    (width: number) => {
      onContentSizeChange(width);
      revealActiveTab();
    },
    [revealActiveTab, onContentSizeChange],
  );
}
function TabSlot({
  item,
  isFocused,
  isDragging,
  index,
  tabCount,
  resolvedTabWidth,
  showLabel,
  showCloseButton,
  rail,
  onSelect,
  onClose,
  renderMenu,
  renderTooltip,
  dragHandleProps,
  showDropIndicatorBefore,
  showDropIndicatorAfter,
}: {
  item: TabStripItem;
  isFocused: boolean;
  isDragging: boolean;
  index: number;
  tabCount: number;
  resolvedTabWidth: number;
  showLabel: boolean;
  showCloseButton: boolean;
  rail: WorkspaceTabRailSurface;
  onSelect: TabStripProps["onSelect"];
  onClose: TabStripProps["onClose"];
  renderMenu: TabStripProps["renderMenu"];
  renderTooltip: TabStripProps["renderTooltip"];
  dragHandleProps: DraggableListDragHandleProps | undefined;
  showDropIndicatorBefore: boolean;
  showDropIndicatorAfter: boolean;
}) {
  return (
    <View style={styles.tabSlot}>
      {showDropIndicatorBefore ? (
        <View style={[styles.tabDropIndicator, styles.tabDropIndicatorBefore]} />
      ) : null}
      <TabChip
        tab={item.tab}
        index={index}
        tabCount={tabCount}
        isActive={item.isActive}
        isDragging={isDragging}
        isFocused={isFocused}
        resolvedTabWidth={resolvedTabWidth}
        showLabel={showLabel}
        showCloseButton={showCloseButton}
        rail={rail}
        isClosingTab={item.isClosing}
        presentation={item.presentation}
        name={item.name}
        onSelect={onSelect}
        onClose={onClose}
        renderMenu={renderMenu}
        renderTooltip={renderTooltip}
        dragHandleProps={dragHandleProps}
      />
      {showDropIndicatorAfter ? (
        <View style={[styles.tabDropIndicator, styles.tabDropIndicatorAfter]} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  tabsContainer: {
    minWidth: 0,
    height: WORKSPACE_SECONDARY_HEADER_HEIGHT,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    flexDirection: "row",
    alignItems: "center",
    overflow: "visible",
  },
  tabsContainerSidebar: {
    backgroundColor: theme.colors.surfaceSidebar,
  },
  tabsScroll: {
    minWidth: 0,
  },
  tabsScrollContainer: {
    minWidth: 0,
    flex: 1,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "stretch",
  },
  tabsScrollFitContent: {
    flexGrow: 0,
    flexShrink: 1,
  },
  tabsScrollOverflow: {
    flex: 1,
  },
  tabsContent: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: TAB_ROW_PADDING_HORIZONTAL,
  },
  exitFocusModeSlot: {
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[0.5],
    borderRightWidth: 1,
    borderRightColor: theme.colors.border,
  },
  inlineAddButton: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[1],
  },
  inlineNewTabButton: {
    width: CONTROL_HEIGHTS.sm,
    height: CONTROL_HEIGHTS.sm,
  },
  paneSplitActions: {
    paddingHorizontal: PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING,
    marginRight: PANE_SPLIT_ACTIONS_OUTER_MARGIN,
  },
  tab: {
    height: CONTROL_HEIGHTS.sm,
    paddingHorizontal: TAB_CHIP_HORIZONTAL_PADDING,
    borderRadius: theme.borderRadius.md,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    userSelect: "none",
  },
  tabFill: (backdrop: SurfaceBackdrop) => ({
    backgroundColor: theme.colors[backdrop],
  }),
  tabHoverFrame: {
    position: "relative",
  },
  tabSlot: {
    position: "relative",
    overflow: "visible",
    marginHorizontal: TAB_CHIP_GAP / 2,
  },
  tabHandle: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flex: 1,
    minWidth: 0,
    userSelect: "none",
  },
  tabIcon: {
    width: TAB_ICON_WIDTH,
    height: TAB_ICON_WIDTH,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  // The chip box stops at the slot's padding box, so the gap between two chips runs from
  // -TAB_CHIP_GAP to 0. Centre a TAB_DROP_INDICATOR_WIDTH pill in it.
  tabDropIndicator: {
    position: "absolute",
    top: theme.spacing[0.5],
    bottom: theme.spacing[0.5],
    width: TAB_DROP_INDICATOR_WIDTH,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    zIndex: 10,
    pointerEvents: "none",
  },
  tabDropIndicatorBefore: {
    left: -TAB_CHIP_GAP / 2 - TAB_DROP_INDICATOR_WIDTH / 2,
  },
  tabDropIndicatorAfter: {
    right: -TAB_CHIP_GAP / 2 - TAB_DROP_INDICATOR_WIDTH / 2,
  },
  tabLabel: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    userSelect: "none",
  },
  tabLabelMeasurements: {
    position: "absolute",
    top: 0,
    left: 0,
    opacity: 0,
    alignItems: "flex-start",
    pointerEvents: "none",
  },
  tabLabelMeasurement: {
    flexShrink: 0,
  },
  tabLabelSkeleton: {
    width: 96,
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
    height: 10,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    opacity: 0.9,
  },
  tabLabelActive: {
    color: theme.colors.foreground,
  },
  tabTrailingOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 48,
    borderTopRightRadius: theme.borderRadius.md,
    borderBottomRightRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 2,
    overflow: "hidden",
  },
  tabTrailingOverlayShown: {
    opacity: 1,
  },
  tabTrailingOverlayHidden: {
    opacity: 0,
  },
  tabCloseButton: {
    position: "absolute",
    right: 4,
    width: 18,
    height: 18,
    borderRadius: theme.borderRadius.sm,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1,
  },
  tabModifiedDot: {
    width: TAB_MODIFIED_DOT_SIZE,
    height: TAB_MODIFIED_DOT_SIZE,
    flexShrink: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
  newTabTooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
}));
