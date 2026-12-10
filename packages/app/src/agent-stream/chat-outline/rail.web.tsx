import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Pressable,
  Text,
  View,
  type GestureResponderEvent,
  type PointerEvent as RNPointerEvent,
} from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { hasFinePointer } from "@/hooks/pointer-capabilities";
import { useHoverSafeZone } from "@/hooks/use-hover-safe-zone";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import {
  CHAT_OUTLINE_CAPPED_RAIL_HEIGHT,
  CHAT_OUTLINE_LIST_HEIGHT,
  CHAT_OUTLINE_MAX_TICKS,
  CHAT_OUTLINE_POPOVER_GAP,
  CHAT_OUTLINE_RAIL_LEFT,
  CHAT_OUTLINE_RAIL_WIDTH,
  CHAT_OUTLINE_SLOT_HEIGHT,
} from "./geometry";
import { createChatOutlineHoverIntent } from "./hover-intent";
import {
  computeOutlineListScrollTop,
  isLongChatOutline,
  promptTickMagnification,
  resolveActiveChatOutlineTick,
  resolveChatOutlineTickRange,
  resolveOutlineListCenterIndex,
  resolveTickRepresentativePromptIndex,
  resolveWheelScrollDeltaY,
} from "./model";
import { OutlineListPopover } from "./outline-list.web";
import type { ChatOutlineRailProps } from "./rail";

// Hover tracking lives on the rail and the slots, never on the Pressable inside them:
// magnifying a slot must not move the box the pointer is resting on. See docs/hover.md.
const RAIL_WIDTH = CHAT_OUTLINE_RAIL_WIDTH;
const RAIL_LEFT = CHAT_OUTLINE_RAIL_LEFT;
const SLOT_HEIGHT = CHAT_OUTLINE_SLOT_HEIGHT;
const RESTING_PILL_HEIGHT = 2;
const MAGNIFIED_PILL_HEIGHT = 4;
const RESTING_PILL_WIDTH = 10;
const ACTIVE_PILL_WIDTH = 18;
const MAGNIFIED_PILL_WIDTH = 26;
const PREVIEW_WIDTH = 260;
const PREVIEW_HEIGHT = 48;
const PREVIEW_GAP = CHAT_OUTLINE_POPOVER_GAP;
const LIST_CLOSE_GRACE_MS = 160;

function isTouchRecord(record: unknown): boolean {
  if (typeof record !== "object" || record === null) return false;
  if (Reflect.get(record, "pointerType") === "touch") return true;
  const type = Reflect.get(record, "type");
  if (typeof type === "string" && type.startsWith("touch")) return true;
  const sourceCapabilities = Reflect.get(record, "sourceCapabilities");
  return (
    typeof sourceCapabilities === "object" &&
    sourceCapabilities !== null &&
    Reflect.get(sourceCapabilities, "firesTouchEvents") === true
  );
}

function isTouchPressEvent(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  return isTouchRecord(event) || isTouchRecord(Reflect.get(event, "nativeEvent"));
}

function isPointerClickEvent(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  const nativeEvent = Reflect.get(event, "nativeEvent");
  const detail =
    typeof nativeEvent === "object" && nativeEvent !== null
      ? Reflect.get(nativeEvent, "detail")
      : Reflect.get(event, "detail");
  return typeof detail === "number" && detail > 0;
}

export const ChatOutlineRail = memo(function ChatOutlineRail({
  prompts,
  activePrompt,
  onJumpToPrompt,
}: ChatOutlineRailProps) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [isListOpen, setIsListOpen] = useState(false);
  const [isFollowing, setIsFollowing] = useState(true);
  const [hoveredTickIndex, setHoveredTickIndex] = useState<number | null>(null);
  const [focusedTickIndex, setFocusedTickIndex] = useState<number | null>(null);
  const [scrubRevision, setScrubRevision] = useState(0);
  const [measuredListHeight, setMeasuredListHeight] = useState(CHAT_OUTLINE_LIST_HEIGHT);

  const activeSeq = useSyncExternalStore(activePrompt.subscribe, activePrompt.getActiveSeq);
  const prefersReducedMotion = useReducedMotion();
  const panelActive = useRetainedPanelActive();
  const isLong = isLongChatOutline(prompts.length);

  const railRef = useRef<View>(null);
  const listRef = useRef<View>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pointerDownRef = useRef(false);
  const isLongRef = useRef(isLong);
  const isListOpenRef = useRef(isListOpen);
  isLongRef.current = isLong;
  isListOpenRef.current = isListOpen;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const dismissLongOutline = useCallback(() => {
    clearCloseTimer();
    setIsListOpen(false);
    setHoveredTickIndex(null);
    setFocusedTickIndex(null);
    setIsFollowing(true);
  }, [clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    if (closeTimerRef.current !== null) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      dismissLongOutline();
    }, LIST_CLOSE_GRACE_MS);
  }, [dismissLongOutline]);

  const hoverIntent = useMemo(
    () =>
      createChatOutlineHoverIntent({
        activate: (index) => {
          if (!isLongRef.current) {
            setHoveredIndex(index);
            return;
          }
          if (index === null) return;
          clearCloseTimer();
          setIsListOpen(true);
          setIsFollowing(true);
          setHoveredTickIndex(index);
          setScrubRevision((revision) => revision + 1);
        },
        schedule: (callback, delayMs) => window.setTimeout(callback, delayMs),
        cancel: (timerId) => window.clearTimeout(timerId),
      }),
    [clearCloseTimer],
  );

  useEffect(() => {
    if (!isLong || !panelActive) {
      dismissLongOutline();
    }
  }, [dismissLongOutline, isLong, panelActive]);

  useEffect(() => {
    if (isLong) {
      setHoveredIndex(null);
      setFocusedIndex(null);
    }
  }, [isLong]);

  useEffect(
    () => () => {
      clearCloseTimer();
      hoverIntent.dispose();
    },
    [clearCloseTimer, hoverIntent],
  );

  useHoverSafeZone({
    enabled: isLong && isListOpen,
    triggerRef: railRef,
    contentRef: listRef,
    onEnterSafeZone: clearCloseTimer,
    onLeaveSafeZone: scheduleClose,
  });

  useEffect(() => {
    if (!isLong || !isListOpen) return;
    const railElement = railRef.current as unknown as HTMLElement | null;
    if (!railElement) return;
    const handleWheel = (event: WheelEvent) => {
      const scroller = listScrollRef.current;
      if (!scroller) return;
      event.preventDefault();
      clearCloseTimer();
      setIsFollowing(false);
      setHoveredTickIndex(null);
      scroller.scrollTop += resolveWheelScrollDeltaY({
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        viewportHeight: scroller.clientHeight || measuredListHeight,
      });
    };
    railElement.addEventListener("wheel", handleWheel, { passive: false });
    return () => railElement.removeEventListener("wheel", handleWheel);
  }, [clearCloseTimer, isListOpen, isLong, measuredListHeight]);

  const handlePointerDownRail = useCallback(() => {
    pointerDownRef.current = true;
    window.requestAnimationFrame(() => {
      pointerDownRef.current = false;
    });
  }, []);

  const handlePointerEnterRail = useCallback(
    (event: RNPointerEvent) => {
      const pointerType = event.nativeEvent.pointerType || "mouse";
      if (pointerType === "touch") return;
      if (isLong) {
        clearCloseTimer();
        if (isListOpenRef.current) return;
      }
      hoverIntent.enter({ x: event.nativeEvent.clientX, y: event.nativeEvent.clientY });
    },
    [clearCloseTimer, hoverIntent, isLong],
  );

  const handlePointerMoveRail = useCallback(
    (event: RNPointerEvent) => {
      if (event.nativeEvent.pointerType === "touch") return;
      if (isLong && isListOpenRef.current) return;
      hoverIntent.move({ x: event.nativeEvent.clientX, y: event.nativeEvent.clientY });
    },
    [hoverIntent, isLong],
  );

  const handlePointerLeaveRail = useCallback(() => {
    if (!isLong) {
      hoverIntent.leave();
      return;
    }
    if (!isListOpenRef.current) {
      hoverIntent.leave();
      return;
    }
    hoverIntent.dispose();
    scheduleClose();
  }, [hoverIntent, isLong, scheduleClose]);

  const handlePointerEnterTick = useCallback(
    (index: number, pointerType?: string) => {
      if (pointerType === "touch") return;
      if (isLong && isListOpenRef.current) {
        clearCloseTimer();
        setIsFollowing(true);
        setHoveredTickIndex(index);
        setScrubRevision((revision) => revision + 1);
        return;
      }
      hoverIntent.pointAt(index);
    },
    [clearCloseTimer, hoverIntent, isLong],
  );

  const handleFocusChange = useCallback((index: number, focused: boolean) => {
    setFocusedIndex((current) => {
      if (focused) return index;
      return current === index ? null : current;
    });
  }, []);

  const handleRangeTickFocusChange = useCallback(
    (tickIndex: number, focused: boolean) => {
      if (focused) {
        setFocusedTickIndex(tickIndex);
        if (!pointerDownRef.current) {
          clearCloseTimer();
          setIsListOpen(true);
          setIsFollowing(true);
          setScrubRevision((revision) => revision + 1);
        }
        return;
      }
      setFocusedTickIndex((current) => (current === tickIndex ? null : current));
    },
    [clearCloseTimer],
  );

  const handlePressShortTick = useCallback(
    (slotIndex: number) => {
      const targetPrompt = prompts[slotIndex];
      if (targetPrompt) onJumpToPrompt(targetPrompt.seq);
      handleFocusChange(slotIndex, false);
    },
    [handleFocusChange, onJumpToPrompt, prompts],
  );

  const handlePressRangeTick = useCallback(
    (tickIndex: number, event?: GestureResponderEvent) => {
      const isTouchPress =
        isTouchPressEvent(event) || (!hasFinePointer() && isPointerClickEvent(event));
      if (isTouchPress) {
        hoverIntent.dispose();
        clearCloseTimer();
        setIsListOpen(true);
        setIsFollowing(true);
        setHoveredTickIndex(tickIndex);
        setScrubRevision((revision) => revision + 1);
        return;
      }
      const representativeIndex = resolveTickRepresentativePromptIndex(tickIndex, prompts.length);
      if (representativeIndex !== null) {
        const prompt = prompts[representativeIndex];
        if (prompt) onJumpToPrompt(prompt.seq);
      }
      hoverIntent.dispose();
      dismissLongOutline();
    },
    [clearCloseTimer, dismissLongOutline, hoverIntent, onJumpToPrompt, prompts],
  );

  const handlePointerEnterList = useCallback(() => {
    clearCloseTimer();
    setIsFollowing(false);
    setHoveredTickIndex(null);
    const scroller = listScrollRef.current;
    if (scroller && typeof scroller.scrollTo === "function") {
      // Cancel any in-flight smooth scroll so the list freezes at the row under the user's eye.
      scroller.scrollTo({ top: scroller.scrollTop, behavior: "auto" });
    }
  }, [clearCloseTimer]);

  const handlePointerLeaveList = useCallback(() => {
    scheduleClose();
  }, [scheduleClose]);

  const handleSelectListPrompt = useCallback(
    (seq: number) => {
      onJumpToPrompt(seq);
      hoverIntent.dispose();
      dismissLongOutline();
    },
    [dismissLongOutline, hoverIntent, onJumpToPrompt],
  );

  const handleDismissList = useCallback(() => {
    hoverIntent.dispose();
    dismissLongOutline();
  }, [dismissLongOutline, hoverIntent]);

  const promptIndexBySeq = useMemo(() => {
    const map = new Map<number, number>();
    for (let index = 0; index < prompts.length; index += 1) {
      const prompt = prompts[index];
      if (prompt) map.set(prompt.seq, index);
    }
    return map;
  }, [prompts]);

  const tickRanges = useMemo(
    () =>
      isLong
        ? Array.from({ length: CHAT_OUTLINE_MAX_TICKS }, (_, tickIndex) =>
            resolveChatOutlineTickRange(tickIndex, prompts.length),
          )
        : [],
    [isLong, prompts.length],
  );

  const activePromptIndex = activeSeq === null ? -1 : (promptIndexBySeq.get(activeSeq) ?? -1);
  const activeTickIndex = isLong
    ? resolveActiveChatOutlineTick(activePromptIndex, prompts.length)
    : null;

  const attentionIndex = hoveredIndex ?? focusedIndex;
  const attentionTickIndex = hoveredTickIndex ?? focusedTickIndex;
  const hoveredRange =
    isLong && attentionTickIndex !== null ? (tickRanges[attentionTickIndex] ?? null) : null;

  const targetScrollTop = useMemo(() => {
    if (!isLong || !isListOpen || !isFollowing) return null;
    const centerIndex =
      hoveredRange !== null
        ? resolveOutlineListCenterIndex(hoveredRange)
        : Math.max(0, activePromptIndex);
    return computeOutlineListScrollTop({
      targetPromptIndex: centerIndex,
      promptCount: prompts.length,
      listHeight: measuredListHeight,
    });
  }, [
    activePromptIndex,
    hoveredRange,
    isFollowing,
    isListOpen,
    isLong,
    measuredListHeight,
    prompts.length,
  ]);

  const initialScrollTop = useMemo(() => {
    if (!isLong) return 0;
    const centerIndex =
      hoveredRange !== null
        ? resolveOutlineListCenterIndex(hoveredRange)
        : Math.max(0, activePromptIndex);
    return computeOutlineListScrollTop({
      targetPromptIndex: centerIndex,
      promptCount: prompts.length,
      listHeight: measuredListHeight,
    });
  }, [activePromptIndex, hoveredRange, isLong, measuredListHeight, prompts.length]);

  return (
    <>
      <View
        ref={railRef}
        style={isLong ? styles.railCapped : styles.rail}
        role="tablist"
        testID="chat-outline-rail"
        onPointerDown={handlePointerDownRail}
        onPointerEnter={handlePointerEnterRail}
        onPointerMove={handlePointerMoveRail}
        onPointerLeave={handlePointerLeaveRail}
      >
        {isLong
          ? tickRanges.map((range) => {
              const firstPreview = prompts[range.start]?.preview ?? "";
              const label =
                range.end - range.start === 1
                  ? `Prompt ${range.start + 1} of ${prompts.length}: ${firstPreview}`
                  : `Prompts ${range.start + 1}–${range.end} of ${prompts.length}: ${firstPreview}`;
              return (
                <ChatOutlineSlot
                  key={range.tickIndex}
                  index={range.tickIndex}
                  label={label}
                  testID={`chat-outline-range-tick-${range.tickIndex}`}
                  fixedHeight
                  isActive={range.tickIndex === activeTickIndex}
                  hasAttention={range.tickIndex === attentionTickIndex}
                  magnification={
                    prefersReducedMotion || attentionTickIndex === null
                      ? 0
                      : promptTickMagnification(range.tickIndex - attentionTickIndex)
                  }
                  onHover={handlePointerEnterTick}
                  onFocusChange={handleRangeTickFocusChange}
                  onPress={handlePressRangeTick}
                />
              );
            })
          : prompts.map((prompt, index) => (
              <ChatOutlineSlot
                key={prompt.seq}
                index={index}
                label={`${index + 1} of ${prompts.length}: ${prompt.preview}`}
                testID={`chat-outline-tick-${prompt.seq}`}
                preview={prompt.preview}
                isActive={prompt.seq === activeSeq}
                hasAttention={index === attentionIndex}
                magnification={
                  prefersReducedMotion || attentionIndex === null
                    ? 0
                    : promptTickMagnification(index - attentionIndex)
                }
                onHover={handlePointerEnterTick}
                onFocusChange={handleFocusChange}
                onPress={handlePressShortTick}
              />
            ))}
      </View>
      {isLong && isListOpen ? (
        <OutlineListPopover
          prompts={prompts}
          activePromptIndex={activePromptIndex}
          hoveredRange={hoveredRange}
          isFollowing={isFollowing}
          anchorRailRef={railRef}
          listRef={listRef}
          scrollContainerRef={listScrollRef}
          initialScrollTop={initialScrollTop}
          targetScrollTop={targetScrollTop}
          scrollRequestKey={scrubRevision}
          prefersReducedMotion={prefersReducedMotion}
          onPointerEnter={handlePointerEnterList}
          onPointerLeave={handlePointerLeaveList}
          onMeasuredHeight={setMeasuredListHeight}
          onSelectPrompt={handleSelectListPrompt}
          onDismiss={handleDismissList}
        />
      ) : null}
    </>
  );
});

interface ChatOutlineSlotProps {
  index: number;
  label: string;
  testID: string;
  preview?: string;
  fixedHeight?: boolean;
  isActive: boolean;
  hasAttention: boolean;
  magnification: number;
  onHover: (index: number, pointerType?: string) => void;
  onFocusChange: (index: number, focused: boolean) => void;
  onPress: (index: number, event?: GestureResponderEvent) => void;
}

const ChatOutlineSlot = memo(function ChatOutlineSlot({
  index,
  label,
  testID,
  preview,
  fixedHeight = false,
  isActive,
  hasAttention,
  magnification,
  onHover,
  onFocusChange,
  onPress,
}: ChatOutlineSlotProps) {
  const handlePress = useCallback(
    (event: GestureResponderEvent) => onPress(index, event),
    [index, onPress],
  );
  const handlePointerEnter = useCallback(
    (event: RNPointerEvent) => onHover(index, event.nativeEvent.pointerType),
    [index, onHover],
  );
  const handleFocus = useCallback(() => onFocusChange(index, true), [index, onFocusChange]);
  const handleBlur = useCallback(() => onFocusChange(index, false), [index, onFocusChange]);

  // The pill grows inside a slot that never moves, so magnification can never pull the hit
  // target out from under the pointer.
  const restingWidth = isActive ? ACTIVE_PILL_WIDTH : RESTING_PILL_WIDTH;
  const pillWidth = restingWidth + magnification * (MAGNIFIED_PILL_WIDTH - restingWidth);
  const pillHeight =
    RESTING_PILL_HEIGHT + magnification * (MAGNIFIED_PILL_HEIGHT - RESTING_PILL_HEIGHT);

  return (
    <View style={fixedHeight ? styles.slotFixed : styles.slot} onPointerEnter={handlePointerEnter}>
      <Pressable
        style={styles.target}
        onPress={handlePress}
        onFocus={handleFocus}
        onBlur={handleBlur}
        accessibilityRole="tab"
        aria-selected={isActive}
        accessibilityLabel={label}
        testID={testID}
      >
        <View
          style={[
            styles.pill,
            isActive && styles.pillActive,
            hasAttention && styles.pillAttention,
            inlineUnistylesStyle({ width: pillWidth, height: pillHeight }),
          ]}
        />
      </Pressable>
      {preview !== undefined && hasAttention ? (
        <View style={styles.preview} aria-hidden testID="chat-outline-preview">
          <Text style={styles.previewText} numberOfLines={2}>
            {preview}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  rail: {
    position: "absolute",
    left: RAIL_LEFT,
    top: "10%",
    bottom: "10%",
    width: RAIL_WIDTH,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 2,
  },
  railCapped: {
    position: "absolute",
    left: RAIL_LEFT,
    top: "50%",
    marginTop: -CHAT_OUTLINE_CAPPED_RAIL_HEIGHT / 2,
    height: CHAT_OUTLINE_CAPPED_RAIL_HEIGHT,
    width: RAIL_WIDTH,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 2,
  },
  // Slots tile the rail with no gaps, so every pixel of the column belongs to a prompt even
  // when a long conversation squeezes them well below their resting height.
  slot: {
    width: RAIL_WIDTH,
    flexBasis: SLOT_HEIGHT,
    flexShrink: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  slotFixed: {
    width: RAIL_WIDTH,
    height: SLOT_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
  },
  // Pills share one left rail and grow rightward, so magnification reads as a bulge moving
  // with the pointer instead of every tick breathing about its own centre.
  target: {
    width: "100%",
    height: "100%",
    alignItems: "flex-start",
    justifyContent: "center",
    paddingLeft: theme.spacing[1],
    borderRadius: theme.borderRadius.base,
  },
  // At rest the pills use low-emphasis chrome so the column stays readable peripherally
  // without competing with the transcript. Attention is the only foreground state.
  pill: {
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.treeGuide,
    transitionProperty: "width, height, background-color",
    transitionDuration: "140ms",
    transitionTimingFunction: "ease-out",
  },
  pillActive: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  pillAttention: {
    backgroundColor: theme.colors.foreground,
  },
  preview: {
    position: "absolute",
    left: RAIL_WIDTH + PREVIEW_GAP,
    top: "50%",
    marginTop: -PREVIEW_HEIGHT / 2,
    width: PREVIEW_WIDTH,
    height: PREVIEW_HEIGHT,
    justifyContent: "center",
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    pointerEvents: "none",
    ...theme.shadow.md,
  },
  previewText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
}));
