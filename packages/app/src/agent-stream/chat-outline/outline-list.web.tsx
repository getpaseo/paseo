import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type RefObject,
  type UIEvent,
} from "react";
import { createPortal } from "react-dom";
import { Text, View, type NativeSyntheticEvent, type TargetedEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ActionScope } from "@/actions";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import {
  CHAT_OUTLINE_LIST_HEIGHT,
  CHAT_OUTLINE_LIST_PADDING_Y,
  CHAT_OUTLINE_LIST_ROW_HEIGHT,
  CHAT_OUTLINE_LIST_WIDTH,
} from "./geometry";
import {
  computeOutlineListPopoverPosition,
  computeOutlineListVirtualSlice,
  type ChatOutlinePrompt,
  type ChatOutlineTickRange,
} from "./model";

const SCROLL_CONTAINER_STYLE: CSSProperties = {
  width: "100%",
  height: "100%",
  overflowY: "auto",
  overflowX: "hidden",
  overscrollBehavior: "contain",
};

const LIST_PADDING_STYLE: CSSProperties = {
  paddingTop: CHAT_OUTLINE_LIST_PADDING_Y,
  paddingBottom: CHAT_OUTLINE_LIST_PADDING_Y,
};

export interface OutlineListPopoverProps {
  prompts: readonly ChatOutlinePrompt[];
  activePromptIndex: number;
  hoveredRange: ChatOutlineTickRange | null;
  isFollowing: boolean;
  anchorRailRef: RefObject<View | null>;
  listRef: RefObject<View | null>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  initialScrollTop: number;
  targetScrollTop: number | null;
  scrollRequestKey: number;
  prefersReducedMotion: boolean;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onMeasuredHeight?: (height: number) => void;
  onSelectPrompt: (seq: number) => void;
  onDismiss: () => void;
}

export const OutlineListPopover = memo(function OutlineListPopover({
  prompts,
  activePromptIndex,
  hoveredRange,
  isFollowing,
  anchorRailRef,
  listRef,
  scrollContainerRef,
  initialScrollTop,
  targetScrollTop,
  scrollRequestKey,
  prefersReducedMotion,
  onPointerEnter,
  onPointerLeave,
  onMeasuredHeight,
  onSelectPrompt,
  onDismiss,
}: OutlineListPopoverProps) {
  const floatingLayer = useOverlayLayer("floating");
  const [scrollTop, setScrollTop] = useState(initialScrollTop);
  const [position, setPosition] = useState<{ left: number; top: number; height: number }>({
    left: -9999,
    top: -9999,
    height: CHAT_OUTLINE_LIST_HEIGHT,
  });
  const didApplyInitialScrollRef = useRef(false);

  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent): boolean => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
        return true;
      }
      return false;
    },
    [onDismiss],
  );

  const overlayHandle = useOverlayRegistration({
    name: "paseo/chat-outline-list",
    keys: ["Escape"],
    active: true,
    layer: floatingLayer,
    onKeyDown: handleKeyDown,
    manageFocus: false,
  });

  const setPopoverRef = useCallback(
    (node: View | null) => {
      listRef.current = node;
      overlayHandle.ref(node);
    },
    [listRef, overlayHandle],
  );

  const measurePosition = useCallback(() => {
    const railElement = anchorRailRef.current as unknown as HTMLElement | null;
    if (!railElement) return;
    const railRect = railElement.getBoundingClientRect();
    const viewportElement = railElement.parentElement;
    const viewportRect = viewportElement
      ? viewportElement.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight, right: window.innerWidth };
    const next = computeOutlineListPopoverPosition({ railRect, viewportRect });
    setPosition((current) => {
      if (
        current.left === next.left &&
        current.top === next.top &&
        current.height === next.height
      ) {
        return current;
      }
      return next;
    });
    onMeasuredHeight?.(next.height);
  }, [anchorRailRef, onMeasuredHeight]);

  useLayoutEffect(() => {
    measurePosition();
    window.addEventListener("resize", measurePosition);
    const railElement = anchorRailRef.current as unknown as HTMLElement | null;
    const viewportElement = railElement?.parentElement ?? null;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && (railElement || viewportElement)) {
      observer = new ResizeObserver(measurePosition);
      if (railElement) observer.observe(railElement);
      if (viewportElement) observer.observe(viewportElement);
    }
    return () => {
      window.removeEventListener("resize", measurePosition);
      observer?.disconnect();
    };
  }, [anchorRailRef, measurePosition, prompts.length]);

  useEffect(() => {
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const listElement = listRef.current as unknown as HTMLElement | null;
      const railElement = anchorRailRef.current as unknown as HTMLElement | null;
      if (listElement?.contains(target) || railElement?.contains(target)) {
        return;
      }
      onDismiss();
    };
    document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    return () => document.removeEventListener("pointerdown", handleOutsidePointerDown, true);
  }, [anchorRailRef, listRef, onDismiss]);

  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || didApplyInitialScrollRef.current) return;
    didApplyInitialScrollRef.current = true;
    scroller.scrollTop = initialScrollTop;
    setScrollTop(scroller.scrollTop);
  }, [initialScrollTop, scrollContainerRef]);

  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || !isFollowing || targetScrollTop === null || scrollRequestKey === 0) return;
    if (Math.abs(scroller.scrollTop - targetScrollTop) < 1) return;
    if (typeof scroller.scrollTo === "function") {
      scroller.scrollTo({
        top: targetScrollTop,
        behavior: prefersReducedMotion ? "auto" : "smooth",
      });
    } else {
      scroller.scrollTop = targetScrollTop;
    }
  }, [isFollowing, prefersReducedMotion, scrollContainerRef, scrollRequestKey, targetScrollTop]);

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  }, []);

  const slice = useMemo(
    () =>
      computeOutlineListVirtualSlice({
        scrollTop,
        viewportHeight: position.height,
        itemCount: prompts.length,
      }),
    [position.height, prompts.length, scrollTop],
  );

  const visibleRows = useMemo(() => {
    const rows: ReactElement[] = [];
    for (let index = slice.startIndex; index < slice.endIndex; index += 1) {
      const prompt = prompts[index];
      if (!prompt) continue;
      const isInHoveredRange =
        hoveredRange !== null && index >= hoveredRange.start && index < hoveredRange.end;
      rows.push(
        <OutlineListRow
          key={prompt.seq}
          prompt={prompt}
          index={index}
          totalPrompts={prompts.length}
          isActive={index === activePromptIndex}
          isFollowing={isFollowing}
          isInHoveredRange={isInHoveredRange}
          onSelect={onSelectPrompt}
        />,
      );
    }
    return rows;
  }, [
    activePromptIndex,
    hoveredRange,
    isFollowing,
    onSelectPrompt,
    prompts,
    slice.endIndex,
    slice.startIndex,
  ]);

  const spacerStyle = useMemo<CSSProperties>(
    () => ({ position: "relative", height: slice.totalHeight }),
    [slice.totalHeight],
  );
  const windowStyle = useMemo<CSSProperties>(
    () => ({
      position: "absolute",
      top: slice.startIndex * CHAT_OUTLINE_LIST_ROW_HEIGHT,
      left: 0,
      right: 0,
    }),
    [slice.startIndex],
  );

  const content = (
    <OverlayLayerProvider layer={floatingLayer}>
      <ActionScope activation={overlayHandle.actionScope}>
        <View
          ref={setPopoverRef}
          testID="chat-outline-list"
          collapsable={false}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          style={[
            styles.popover,
            inlineUnistylesStyle({
              left: position.left,
              top: position.top,
              height: position.height,
              zIndex: floatingLayer,
            }),
          ]}
        >
          <div
            ref={scrollContainerRef}
            role="listbox"
            aria-label="Conversation prompts"
            style={SCROLL_CONTAINER_STYLE}
            onScroll={handleScroll}
            data-testid="chat-outline-list-scroll"
          >
            <div style={LIST_PADDING_STYLE}>
              <div style={spacerStyle}>
                <div style={windowStyle}>{visibleRows}</div>
              </div>
            </div>
          </div>
        </View>
      </ActionScope>
    </OverlayLayerProvider>
  );

  if (typeof document === "undefined") {
    return null;
  }
  return createPortal(content, getOverlayRoot());
});

interface OutlineListRowProps {
  prompt: ChatOutlinePrompt;
  index: number;
  totalPrompts: number;
  isActive: boolean;
  isFollowing: boolean;
  isInHoveredRange: boolean;
  onSelect: (seq: number) => void;
}

interface RowVisualState {
  hovered?: boolean;
}

const OutlineListRow = memo(function OutlineListRow({
  prompt,
  index,
  totalPrompts,
  isActive,
  isFollowing,
  isInHoveredRange,
  onSelect,
}: OutlineListRowProps) {
  const [isFocused, setIsFocused] = useState(false);

  const handlePress = useCallback(() => {
    onSelect(prompt.seq);
  }, [onSelect, prompt.seq]);

  const handleFocus = useCallback((event: NativeSyntheticEvent<TargetedEvent>) => {
    const target = event.target as unknown as Element | null;
    const focusVisible = target?.matches?.(":focus-visible") ?? true;
    setIsFocused(focusVisible);
  }, []);

  const handleBlur = useCallback(() => {
    setIsFocused(false);
  }, []);

  const titleStyle = useCallback(
    (hovered: boolean) => {
      if (isFollowing) {
        return [
          styles.rowTitle,
          isInHoveredRange || isActive || hovered || isFocused
            ? styles.rowTitleHighlighted
            : styles.rowTitleDimmed,
        ];
      }
      return [
        styles.rowTitle,
        isActive || hovered || isFocused ? styles.rowTitleHighlighted : null,
      ];
    },
    [isActive, isFocused, isFollowing, isInHoveredRange],
  );

  const rowStyle = useCallback(
    ({ hovered }: RowVisualState) => [
      styles.row,
      Boolean(hovered) && styles.rowHovered,
      isFocused && styles.rowFocused,
    ],
    [isFocused],
  );

  const renderContent = useCallback(
    ({ hovered }: RowVisualState) => (
      <>
        <View style={styles.markerSlot}>
          {isActive ? <View style={styles.markerActivePill} /> : null}
        </View>
        <Text style={titleStyle(Boolean(hovered))} numberOfLines={1} ellipsizeMode="tail">
          {prompt.preview}
        </Text>
        <Text style={styles.rowIndex}>{index + 1}</Text>
      </>
    ),
    [index, isActive, prompt.preview, titleStyle],
  );

  return (
    <PressHighlight
      onPress={handlePress}
      onFocus={handleFocus}
      onBlur={handleBlur}
      role="option"
      aria-selected={isActive}
      accessibilityLabel={`${index + 1} of ${totalPrompts}: ${prompt.preview}`}
      testID={`chat-outline-list-row-${prompt.seq}`}
      style={rowStyle}
      highlightStyle={styles.rowHovered}
    >
      {renderContent}
    </PressHighlight>
  );
});

const styles = StyleSheet.create((theme) => ({
  popover: {
    position: "absolute",
    width: CHAT_OUTLINE_LIST_WIDTH,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    pointerEvents: "auto",
    ...theme.shadow.md,
  },
  row: {
    height: CHAT_OUTLINE_LIST_ROW_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginHorizontal: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderWidth: theme.borderWidth[1],
    borderColor: "transparent",
    borderRadius: theme.borderRadius.md,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  rowHovered: {
    backgroundColor: theme.colors.surface2,
  },
  rowFocused: {
    backgroundColor: theme.colors.surface2,
    borderColor: theme.colors.borderFocus,
  },
  markerSlot: {
    width: 10,
    alignItems: "flex-start",
    justifyContent: "center",
  },
  markerActivePill: {
    width: 8,
    height: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foreground,
  },
  rowTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  rowTitleDimmed: {
    color: theme.colors.foregroundExtraMuted,
  },
  rowTitleHighlighted: {
    color: theme.colors.foreground,
  },
  rowIndex: {
    minWidth: 26,
    textAlign: "right",
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
}));
