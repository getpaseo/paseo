import { tabletTabWidths } from "@/screens/workspace/workspace-tab-layout";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import React, {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Pressable,
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type PointerEvent as RNPointerEvent,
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
import {
  useWorkspaceTabDrag,
  type WorkspaceTabPayload,
} from "@/components/workspace-tab-drag-context";
import {
  SortableList,
  useDragScrollContainer,
  type DragPayload,
  type ScrollableRef,
  type SortableExternalDrop,
  type SortableListRenderItemInfo,
} from "@/dnd";
import { isNative, isWeb } from "@/constants/platform";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { withContentDrag } from "@/components/ui/content-drag";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useShortcutKeys } from "@/keyboard";
import { WORKSPACE_SECONDARY_HEADER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { CONTROL_HEIGHTS, controlHeightForLayout } from "@/components/ui/control-geometry";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { Shortcut } from "@/components/ui/shortcut";
import { useWorkspaceTabLayout } from "@/screens/workspace/use-workspace-tab-layout";
import {
  useWorkspaceTabsScroll,
  type WorkspaceTabsScrollHandle,
} from "@/screens/workspace/workspace-tabs-scroll";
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

// `inlineNewTabButton` inside the padding of `inlineAddButton`.
const INLINE_ADD_BUTTON_RESERVED_WIDTH = controlHeightForLayout("sm", false) + SPACING[1] * 2;
const PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING = 2;
const PANE_SPLIT_ACTIONS_OUTER_MARGIN =
  paneContentToolbarTrailingPadding(false, "glyph") - PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING;
const PANE_SPLIT_ACTIONS_RESERVED_WIDTH =
  smallIconButtonChromeFrameSize(false) +
  PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING * 2 +
  PANE_SPLIT_ACTIONS_OUTER_MARGIN;
const PANE_MAXIMIZE_ACTION_RESERVED_WIDTH = smallIconButtonChromeFrameSize(false) + 1;
const EXIT_FOCUS_MODE_RESERVED_WIDTH = smallIconButtonChromeFrameSize(false) + SPACING[0.5] * 2 + 1;
// Tabs and the adjacent New Tab trigger are one control family. Keep their outer box and corner
// token identical; only their horizontal sizing differs (content-width chip versus square icon).
const TAB_CHIP_HORIZONTAL_PADDING = 8;
const TAB_CHIP_GAP = 4;
const TAB_ROW_PADDING_HORIZONTAL = 4;
const TAB_ICON_WIDTH = 14;
const TAB_DROP_INDICATOR_WIDTH = 4;
const TAB_MODIFIED_DOT_SIZE = 8;
const TAB_CLOSE_BUTTON_SIZE = 18;
const TAB_CLOSE_BUTTON_RIGHT = 4;
// When the close button stays visible without hover, reserve its width plus one internal gap so
// short labels and the modified dot stop before the button instead of sitting underneath it.
const TAB_CLOSE_OVERLAY_RESERVED_WIDTH = TAB_CLOSE_BUTTON_RIGHT + TAB_CLOSE_BUTTON_SIZE;
const TAB_CLOSE_RESERVED_PADDING_RIGHT = TAB_CLOSE_OVERLAY_RESERVED_WIDTH + SPACING[1];
// The tab rail only renders in the wide layout, so the device alone picks its glyph size.
const TAB_RAIL_GLYPH_SIZE = paneContentToolbarIconSize(false);
const TAB_MIN_WIDTH = 64;
const TAB_MAX_WIDTH = 160;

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
  const splitRightKeys = useShortcutKeys("paseo.workspace.pane.split.right");
  const splitDownKeys = useShortcutKeys("paseo.workspace.pane.split.down");
  const maximizeKeys = useShortcutKeys("paseo.workspace.pane.maximize.toggle");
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
          shortcut={maximizeKeys}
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
  const focusModeKeys = useShortcutKeys("paseo.workspace.focus.toggle");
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

export type TabPresentationResolver = (
  tab: WorkspaceTabDescriptor,
  render: (presentation: WorkspaceTabPresentation, name: string) => ReactElement,
) => ReactElement;

export function tabKeyExtractor(item: TabStripItem) {
  return `${item.tab.key}:${item.tab.kind}`;
}

export interface TabStripProps {
  tabs: TabStripItem[];
  /** Resolves one tab's presentation synchronously during render so chips mount on Commit 1. */
  resolvePresentation: TabPresentationResolver;
  /** The surface the strip paints. */
  rail?: WorkspaceTabRailSurface;
  /** Names the pane a dragged tab comes from. */
  paneId?: string;
  isFocused?: boolean;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => Promise<void> | void;
  /** The tab's context menu content. */
  renderMenu: (tab: WorkspaceTabDescriptor, context: TabMenuContext) => ReactNode;
  /** A richer tooltip body than the tab's name, or null to show the name. */
  renderTooltip?: (tab: WorkspaceTabDescriptor, name: string) => ReactNode;
  renderNewTabMenu: () => ReactNode;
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
  backdrop,
  tabLabelSkeletonStyle,
  tabLabelStyle,
  modifiedTestId,
}: {
  presentation: WorkspaceTabPresentation;
  isHighlighted: boolean;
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
      {presentation.titleState === "loading" ? (
        <View style={tabLabelSkeletonStyle} />
      ) : (
        <Text style={tabLabelStyle} selectable={false} numberOfLines={1} ellipsizeMode="tail">
          {presentation.label}
        </Text>
      )}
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
  allowCloseButton,
  rail,
  isClosingTab,
  presentation,
  name,
  onSelect,
  onClose,
  renderMenu,
  renderTooltip,
}: {
  tab: WorkspaceTabDescriptor;
  index: number;
  tabCount: number;
  isActive: boolean;
  isDragging: boolean;
  isFocused: boolean;
  allowCloseButton: boolean;
  /** The surface the row paints, so chip fills and their knockouts match the host. */
  rail: WorkspaceTabRailSurface;
  isClosingTab: boolean;
  presentation: WorkspaceTabPresentation;
  name: string;
  onSelect: TabStripProps["onSelect"];
  onClose: TabStripProps["onClose"];
  renderMenu: TabStripProps["renderMenu"];
  renderTooltip: TabStripProps["renderTooltip"];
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
  const showCloseButton = allowCloseButton && presentation.showCloseButton;
  const reserveCloseButtonSpace = showCloseButton && revealsWithoutHover;
  const showCloseControl = showCloseButton && (hovered || revealsWithoutHover || isClosingTab);

  const tabChipStyle = useCallback(
    () => [
      styles.tab,
      reserveCloseButtonSpace && styles.tabWithReservedCloseButton,
      isFilled && styles.tabFill(chipBackdrop),
      isWeb && isDragging && ({ cursor: "grabbing" } as object),
    ],
    [chipBackdrop, isDragging, isFilled, reserveCloseButtonSpace],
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
              testID={`workspace-tab-${testIdentity}`}
              enabled={!isDragging}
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
              reserveCloseButtonSpace && styles.tabTrailingOverlayReserved,
              showCloseControl ? styles.tabTrailingOverlayShown : styles.tabTrailingOverlayHidden,
            ]}
          >
            {reserveCloseButtonSpace ? null : (
              <TrailingActionScrim
                backdrop={chipBackdrop}
                testID={`tab-trailing-scrim-${testIdentity}`}
              />
            )}
            <Pressable
              {...(CLOSE_BUTTON_DRAG_BLOCKERS as object)}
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
      INLINE_ADD_BUTTON_RESERVED_WIDTH +
        (input.focusModeEnabled ? EXIT_FOCUS_MODE_RESERVED_WIDTH : 0) +
        (input.showPaneSplitActions ? PANE_SPLIT_ACTIONS_RESERVED_WIDTH : 0) +
        (input.showPaneMaximizeAction ? PANE_MAXIMIZE_ACTION_RESERVED_WIDTH : 0),
    ),
    rowPaddingHorizontal: TAB_ROW_PADDING_HORIZONTAL,
    tabGap: TAB_CHIP_GAP,
    minTabWidth: TAB_MIN_WIDTH,
    maxTabWidth: TAB_MAX_WIDTH,
  };
}

const CLOSE_BUTTON_DRAG_BLOCKERS = {
  dataSet: { dndIgnore: "true" },
  onPointerDown: (event: { stopPropagation?: () => void }) => {
    event.stopPropagation?.();
  },
  onMouseDown: (event: { stopPropagation?: () => void }) => {
    event.stopPropagation?.();
  },
  onKeyDown: (event: { stopPropagation?: () => void }) => {
    event.stopPropagation?.();
  },
} as const;

type OverflowTabScrollProps = Omit<
  ComponentProps<typeof Animated.ScrollView>,
  "scrollEnabled" | "ref"
> & {
  scrollEnabled?: boolean;
};

const ContentDragAnimatedScrollView = withContentDrag<OverflowTabScrollProps, ScrollView>(
  Animated.ScrollView as React.ComponentType<
    OverflowTabScrollProps & { ref?: React.Ref<ScrollView> }
  >,
);

/**
 * Owns its own scroll-boundary state so transitioning back into overflow mode always starts
 * with a clean zero scroll offset instead of carrying stale shade visibility from an earlier
 * overflow session.
 */
function OverflowTabScrollView({
  scroll,
  rail,
  children,
}: {
  scroll: WorkspaceTabsScrollHandle;
  rail: WorkspaceTabRailSurface;
  children: ReactNode;
}) {
  const {
    scrollProps: dndScrollProps,
    reportScrollMetrics,
    ScrollScope,
  } = useDragScrollContainer({
    scrollRef: scroll.ref as RefObject<ScrollableRef | null>,
    axis: "horizontal",
  });
  const handleScrollMetrics = useCallback(
    (offset: number, contentWidth: number, viewportWidth: number) => {
      reportScrollMetrics({
        offset,
        contentSize: contentWidth,
        viewportSize: viewportWidth,
      });
    },
    [reportScrollMetrics],
  );
  const tabScrollBoundary = useHorizontalScrollBoundary({
    onViewportChange: scroll.onViewportChange,
    onScrollMetrics: handleScrollMetrics,
  });

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      tabScrollBoundary.onLayout(event);
      dndScrollProps.onLayout(event);
    },
    [dndScrollProps, tabScrollBoundary],
  );
  const handleContentSizeChange = useCallback(
    (width: number, height: number) => {
      tabScrollBoundary.onContentSizeChange(width);
      dndScrollProps.onContentSizeChange(width, height);
    },
    [dndScrollProps, tabScrollBoundary],
  );

  return (
    <>
      <ContentDragAnimatedScrollView
        ref={scroll.ref}
        horizontal
        scrollEnabled
        testID="workspace-tabs-scroll"
        style={[styles.tabsScroll, styles.tabsScrollOverflow]}
        contentContainerStyle={styles.tabsContent}
        showsHorizontalScrollIndicator={false}
        onLayout={handleLayout}
        onContentSizeChange={handleContentSizeChange}
        onScroll={tabScrollBoundary.onScroll}
        scrollEventThrottle={16}
      >
        <ScrollScope>{children}</ScrollScope>
      </ContentDragAnimatedScrollView>
      <HorizontalScrollBoundaryShades
        visible
        backdrop={rail}
        testIDPrefix="workspace-tabs-scroll-shade"
        leftStyle={tabScrollBoundary.leftShadeStyle}
        rightStyle={tabScrollBoundary.rightShadeStyle}
      />
    </>
  );
}

const NOOP_REORDER = () => {};

export function TabStrip({
  tabs,
  resolvePresentation,
  rail = "surface",
  paneId,
  isFocused = false,
  onSelect,
  onClose,
  renderMenu,
  renderTooltip,
  renderNewTabMenu,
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
  const isCompact = useIsCompactFormFactor();
  const panelActive = useRetainedPanelActive();
  const newTabKeys = useShortcutKeys("paseo.workspace.tab.menu.open");
  const tabDrag = useWorkspaceTabDrag();

  const layoutMetrics = useMemo(
    () =>
      buildWorkspaceTabLayoutMetrics({
        focusModeEnabled,
        showPaneSplitActions,
        showPaneMaximizeAction,
      }),
    [focusModeEnabled, showPaneMaximizeAction, showPaneSplitActions],
  );

  const { layout } = useWorkspaceTabLayout({
    tabCount: tabs.length,
    viewportWidthOverride: tabsContainerWidth > 0 ? tabsContainerWidth : null,
    metrics: layoutMetrics,
    compact: isCompact,
  });
  const allowShrink = !layout.requiresHorizontalScrollFallback;
  const activeTabKey = useMemo(() => {
    const activeTab = tabs.find((item) => item.isActive);
    return activeTab ? tabKeyExtractor(activeTab) : null;
  }, [tabs]);
  const widths = useMemo(
    () =>
      isNative && !isCompact && activeTabKey && tabsContainerWidth > 0
        ? tabletTabWidths(tabsContainerWidth, tabs.length, layoutMetrics, !allowShrink)
        : null,
    [isCompact, activeTabKey, tabsContainerWidth, tabs.length, layoutMetrics, allowShrink],
  );
  const tabKeys = useMemo(() => tabs.map(tabKeyExtractor), [tabs]);
  const tabsScroll = useWorkspaceTabsScroll(
    layout.requiresHorizontalScrollFallback,
    activeTabKey,
    tabKeys,
  );

  const dragDisabled = !paneId || !tabDrag || !panelActive;
  const dragAxis = tabDrag?.allowCrossPane ? "both" : "horizontal";

  const getTabPayload = useMemo(() => {
    if (!paneId) return undefined;
    return (item: TabStripItem): WorkspaceTabPayload => ({
      kind: "workspace-tab",
      paneId,
      tabId: item.tab.tabId,
    });
  }, [paneId]);

  const handleReorder = useCallback(
    (nextTabs: TabStripItem[]) => {
      if (!paneId || !tabDrag) return;
      tabDrag.reorderTabsInPane(
        paneId,
        nextTabs.map((item) => item.tab.tabId),
      );
    },
    [paneId, tabDrag],
  );

  const externalDrop = useMemo<SortableExternalDrop<"workspace-tab"> | undefined>(() => {
    if (!paneId || !tabDrag || !tabDrag.allowCrossPane) return undefined;
    return {
      accepts: (payload: DragPayload): payload is WorkspaceTabPayload =>
        payload.kind === "workspace-tab" &&
        payload.paneId !== paneId &&
        tabDrag.canDropTabInPane(payload, paneId, "tab-strip"),
      onDrop: (payload, insertionIndex) => {
        tabDrag.dropTabInPaneStrip(payload, paneId, insertionIndex);
      },
    };
  }, [paneId, tabDrag]);

  const renderTabPreview = useCallback(
    (item: TabStripItem) => tabDrag?.renderTabPreview(item.tab.tabId) ?? null,
    [tabDrag],
  );

  const renderTabInsertionIndicator = useCallback(
    () => <View style={styles.tabDropIndicator} />,
    [],
  );

  const sortableItemStyle = useMemo(
    () => ({
      flexDirection: "row" as const,
      flexGrow: 0,
      minWidth: TAB_MIN_WIDTH,
      maxWidth: widths?.active ?? layout.maxTabWidth,
      flexShrink: allowShrink ? 1 : 0,
      marginLeft: TAB_CHIP_GAP / 2,
      marginRight: TAB_CHIP_GAP / 2,
    }),
    [allowShrink, layout.maxTabWidth, widths],
  );

  const onSidebar = rail === "sidebar";

  const renderTab = useCallback(
    ({ item, index, isDragging }: SortableListRenderItemInfo<TabStripItem>) => (
      <TabSlot
        key={`${item.tab.key}:${item.tab.kind}`}
        tab={item.tab}
        isActive={item.isActive}
        isClosing={item.isClosing}
        resolvePresentation={resolvePresentation}
        isFocused={isFocused}
        isDragging={isDragging}
        index={index}
        tabCount={tabs.length}
        maxWidth={widths && !item.isActive ? widths.inactive : undefined}
        allowCloseButton={layout.closeButtonPolicy === "all"}
        rail={rail}
        onSelect={onSelect}
        onClose={onClose}
        renderMenu={renderMenu}
        renderTooltip={renderTooltip}
      />
    ),
    [
      isFocused,
      widths,
      layout.closeButtonPolicy,
      onClose,
      onSelect,
      rail,
      renderMenu,
      renderTooltip,
      resolvePresentation,
      tabs.length,
    ],
  );

  const pointer = useRef<TabPointer | null>(null);
  // Moving the pointer only updates the ref. Notify chips when the visible tab count changes.
  const rowHover = useMemo(() => ({ pointer, tabCount: tabs.length }), [tabs.length]);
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

  const inlineAddButton = useMemo(
    () => (
      <WorkspaceNewTabButton
        renderMenu={renderNewTabMenu}
        placement="inline"
        shortcutKeys={newTabKeys}
      />
    ),
    [newTabKeys, renderNewTabMenu],
  );

  const fittingListStyle = useMemo(
    () => [styles.tabsScroll, styles.tabsScrollFitContent, styles.tabsContent],
    [],
  );

  const row = (
    <View
      style={[styles.tabsContainer, onSidebar && styles.tabsContainerSidebar]}
      testID="workspace-tabs-row"
      onPointerMove={recordPointer}
      onPointerDown={recordPointer}
      onPointerLeave={clearPointer}
    >
      <WorkspaceExitFocusModeButton visible={focusModeEnabled} onPress={onExitFocusMode} />
      <View style={styles.tabsScrollContainer}>
        {layout.requiresHorizontalScrollFallback ? (
          <OverflowTabScrollView scroll={tabsScroll} rail={rail}>
            <SortableList
              data={tabs}
              keyExtractor={tabKeyExtractor}
              onReorder={dragDisabled ? NOOP_REORDER : handleReorder}
              axis="horizontal"
              dragAxis={dragAxis}
              feedback="indicator"
              disabled={dragDisabled}
              getItemPayload={getTabPayload}
              externalDrop={externalDrop}
              onItemLayout={tabsScroll.onItemLayout}
              renderPreview={tabDrag ? renderTabPreview : undefined}
              renderInsertionIndicator={renderTabInsertionIndicator}
              style={styles.overflowSortableRow}
              itemStyle={sortableItemStyle}
              renderItem={renderTab}
            />
          </OverflowTabScrollView>
        ) : (
          <SortableList
            data={tabs}
            keyExtractor={tabKeyExtractor}
            onReorder={dragDisabled ? NOOP_REORDER : handleReorder}
            axis="horizontal"
            dragAxis={dragAxis}
            feedback="indicator"
            disabled={dragDisabled}
            getItemPayload={getTabPayload}
            externalDrop={externalDrop}
            onItemLayout={tabsScroll.onItemLayout}
            footer={inlineAddButton}
            renderPreview={tabDrag ? renderTabPreview : undefined}
            renderInsertionIndicator={renderTabInsertionIndicator}
            style={fittingListStyle}
            itemStyle={sortableItemStyle}
            testID="workspace-tabs-scroll"
            renderItem={renderTab}
          />
        )}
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

const TabSlot = React.memo(function TabSlot({
  maxWidth,
  tab,
  isActive,
  isClosing,
  resolvePresentation,
  isFocused,
  isDragging,
  index,
  tabCount,
  allowCloseButton,
  rail,
  onSelect,
  onClose,
  renderMenu,
  renderTooltip,
}: {
  tab: WorkspaceTabDescriptor;
  isActive: boolean;
  isClosing: boolean;
  resolvePresentation: TabPresentationResolver;
  isFocused: boolean;
  isDragging: boolean;
  index: number;
  tabCount: number;
  allowCloseButton: boolean;
  rail: WorkspaceTabRailSurface;
  onSelect: TabStripProps["onSelect"];
  onClose: TabStripProps["onClose"];
  renderMenu: TabStripProps["renderMenu"];
  renderTooltip: TabStripProps["renderTooltip"];
  maxWidth?: number;
}) {
  return (
    <View style={[styles.tabSlot, maxWidth !== undefined && { maxWidth }]}>
      {resolvePresentation(tab, (presentation, name) => (
        <TabChip
          tab={tab}
          index={index}
          tabCount={tabCount}
          isActive={isActive}
          isDragging={isDragging}
          isFocused={isFocused}
          allowCloseButton={allowCloseButton}
          rail={rail}
          isClosingTab={isClosing}
          presentation={presentation}
          name={name}
          onSelect={onSelect}
          onClose={onClose}
          renderMenu={renderMenu}
          renderTooltip={renderTooltip}
        />
      ))}
    </View>
  );
});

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
    flex: 1,
    minWidth: 0,
  },
  tabsScrollOverflow: {
    flex: 1,
  },
  overflowSortableRow: {
    flexDirection: "row",
    alignItems: "center",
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
    flexShrink: 0,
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
    paddingLeft: TAB_CHIP_HORIZONTAL_PADDING,
    paddingRight: TAB_CHIP_HORIZONTAL_PADDING,
    borderRadius: theme.borderRadius.md,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    // Neither the chip nor its wrappers may set `flexGrow`. React Native's Yoga lets a growing child
    // fill a content-sized parent up to its `maxWidth`, which makes every short tab TAB_MAX_WIDTH
    // wide. The minimum sits here so the painted pill reaches it, not only the slot around it.
    flexShrink: 1,
    minWidth: TAB_MIN_WIDTH,
    userSelect: "none",
  },
  tabWithReservedCloseButton: {
    paddingRight: TAB_CLOSE_RESERVED_PADDING_RIGHT,
  },
  tabFill: (backdrop: SurfaceBackdrop) => ({
    backgroundColor: theme.colors[backdrop],
  }),
  tabHoverFrame: {
    position: "relative",
    flexDirection: "row",
    flexShrink: 1,
    minWidth: 0,
  },
  tabSlot: {
    position: "relative",
    overflow: "visible",
    flexDirection: "row",
    flexShrink: 1,
    minWidth: 0,
  },
  tabHandle: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 1,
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
  // Centre a TAB_DROP_INDICATOR_WIDTH pill at the indicator's x offset in the gap between chips.
  tabDropIndicator: {
    flex: 1,
    width: TAB_DROP_INDICATOR_WIDTH,
    marginVertical: theme.spacing[0.5],
    transform: [{ translateX: -TAB_DROP_INDICATOR_WIDTH / 2 }],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    pointerEvents: "none",
  },
  tabLabel: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    userSelect: "none",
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
  tabTrailingOverlayReserved: {
    width: TAB_CLOSE_OVERLAY_RESERVED_WIDTH,
  },
  tabTrailingOverlayShown: {
    opacity: 1,
  },
  tabTrailingOverlayHidden: {
    opacity: 0,
  },
  tabCloseButton: {
    position: "absolute",
    right: TAB_CLOSE_BUTTON_RIGHT,
    width: TAB_CLOSE_BUTTON_SIZE,
    height: TAB_CLOSE_BUTTON_SIZE,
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
