import {
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import {
  ScrollView,
  Text,
  View,
  type AccessibilityRole,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PointerEvent as RNPointerEvent,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ActionScope } from "@/actions";
import { focusCameFromKeyboard } from "@/components/ui/focus-origin";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import {
  CHAT_OUTLINE_LIST_PADDING_Y,
  CHAT_OUTLINE_LIST_ROW_HEIGHT,
  CHAT_OUTLINE_LIST_WIDTH,
  CHAT_OUTLINE_POPOVER_GAP,
} from "../geometry";
import {
  computeOutlineListScrollTop,
  resolveOutlineListCenterIndex,
  resolveWheelScrollDeltaY,
  type ActivePromptSource,
  type ChatOutlinePrompt,
} from "../model";
import type { OutlineInteraction } from "./interaction";
import { resolveRenderedRows, resolveRevealTop } from "./rows";
import type { Outline } from "./ticks";
import { useIsReadingWithin, useOutlineInteraction } from "./use-outline-state";
import type { RailWheelEvent } from "./use-rail-wheel";

// A declared key never reaches the control that has focus, so Enter is the list's only while a row
// has focus, and a focused tick keeps it. Rows need this because GPUI does not turn Enter into a
// press on an `option`.
const LIST_KEYS = ["Escape"];
const ROW_KEYS = ["Escape", "Enter"];

// The rows are options, which need a listbox around them. React Native passes the role through, but
// its types do not list it.
const LISTBOX_ROLE = "listbox" as AccessibilityRole;

export interface ChatOutlineListHandle {
  scrollByWheel(event: RailWheelEvent): void;
}

export interface ChatOutlineListProps {
  ref: Ref<ChatOutlineListHandle>;
  outline: Outline;
  activePrompt: ActivePromptSource;
  interaction: OutlineInteraction;
  /** Where the surface goes in the rail's own coordinates. */
  position: { left: number; top: number; height: number };
  onJumpToPrompt: (seq: number) => void;
  onSchedulePrefetch: (seq: number) => void;
  onImmediatePrefetch: (seq: number) => void;
  onCancelPrefetch: () => void;
}

interface ScrollRequest {
  top: number;
}

/** Every prompt, in a list beside the rail that follows the tick the reader points at. */
export function ChatOutlineList({
  ref,
  outline,
  activePrompt,
  interaction,
  position,
  onJumpToPrompt,
  onSchedulePrefetch,
  onImmediatePrefetch,
  onCancelPrefetch,
}: ChatOutlineListProps) {
  const { prompts, ticks } = outline;
  const { height } = position;
  const layer = useOverlayLayer("floating");
  const isScrubbing = useOutlineInteraction(interaction, ({ list }) => list === "scrubbing");
  const attentionTick = useOutlineInteraction(interaction, (state) => state.attentionTick);
  const scrubbed = isScrubbing && attentionTick !== null ? (ticks[attentionTick] ?? null) : null;

  const handleSelect = useCallback(
    (seq: number) => {
      onJumpToPrompt(seq);
      interaction.finishJump();
    },
    [interaction, onJumpToPrompt],
  );

  const [focusedSeq, setFocusedSeq] = useState<number | null>(null);
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent): boolean => {
      if (event.key === "Enter" && focusedSeq !== null) {
        handleSelect(focusedSeq);
      } else if (event.key === "Escape") {
        onCancelPrefetch();
        interaction.dismiss();
      } else {
        return false;
      }
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    [focusedSeq, handleSelect, interaction, onCancelPrefetch],
  );
  const overlay = useOverlayRegistration({
    name: "paseo.chat-outline-list",
    keys: focusedSeq === null ? LIST_KEYS : ROW_KEYS,
    active: true,
    layer,
    onKeyDown: handleKeyDown,
    manageFocus: false,
  });

  const scrubRequest = useMemo<ScrollRequest | null>(
    () =>
      scrubbed && {
        top: computeOutlineListScrollTop({
          targetPromptIndex: resolveOutlineListCenterIndex({
            tickIndex: scrubbed.index,
            start: scrubbed.start,
            end: scrubbed.end,
          }),
          promptCount: prompts.length,
          listHeight: height,
        }),
      },
    [height, prompts.length, scrubbed],
  );
  // From the wheel over the rail, or from the keyboard reaching a row that is out of view.
  const [readerRequest, setReaderRequest] = useState<ScrollRequest | null>(null);
  const request = scrubRequest ?? readerRequest;

  const scrollerRef = useRef<ScrollView>(null);
  const [initialTop] = useState(request?.top ?? 0);
  const [scrollTop, setScrollTop] = useState(initialTop);
  // Where the next request starts from. After a request, that is the place it asked for, because
  // reports of the way there arrive late.
  const originRef = useRef(initialTop);
  const followsRequestRef = useRef(true);

  // The rows and tint of the destination are in this commit, so scrolling here, before it is
  // drawn, puts all three on screen in the same frame.
  useLayoutEffect(() => {
    if (!request) return;
    followsRequestRef.current = true;
    originRef.current = request.top;
    scrollerRef.current?.scrollTo({ y: request.top, animated: false });
  }, [request]);

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const top = event.nativeEvent.contentOffset.y;
    setScrollTop(top);
    if (!followsRequestRef.current) originRef.current = top;
  }, []);

  const maxScrollTop = Math.max(
    0,
    prompts.length * CHAT_OUTLINE_LIST_ROW_HEIGHT + CHAT_OUTLINE_LIST_PADDING_Y * 2 - height,
  );
  const requestScroll = useCallback(
    (requestedTop: number) => {
      const top = Math.max(0, Math.min(maxScrollTop, requestedTop));
      followsRequestRef.current = true;
      originRef.current = top;
      setReaderRequest({ top });
    },
    [maxScrollTop],
  );
  useImperativeHandle(
    ref,
    () => ({
      scrollByWheel({ deltaY, deltaMode }) {
        requestScroll(
          originRef.current +
            resolveWheelScrollDeltaY({ deltaY, deltaMode, viewportHeight: height }),
        );
      },
    }),
    [height, requestScroll],
  );

  const handleListGapEnter = useCallback(() => {
    onCancelPrefetch();
    interaction.enterListGap();
  }, [interaction, onCancelPrefetch]);
  const handleListLeave = useCallback(() => {
    onCancelPrefetch();
    interaction.leaveList();
  }, [interaction, onCancelPrefetch]);
  const handlePointerEnter = useCallback(() => {
    onCancelPrefetch();
    followsRequestRef.current = false;
    setReaderRequest(null);
    interaction.enterList();
  }, [interaction, onCancelPrefetch]);
  // GPUI does not scroll a focused row into view as a browser does.
  const handleRowFocus = useCallback(
    (index: number, seq: number) => {
      setFocusedSeq(seq);
      requestScroll(
        resolveRevealTop({ index, scrollTop: originRef.current, viewportHeight: height }),
      );
      interaction.focusList();
    },
    [height, interaction, requestScroll],
  );
  const handleRowBlur = useCallback(() => {
    setFocusedSeq(null);
    interaction.blurList();
  }, [interaction]);

  const focusedRow = outline.indexOfSeq(focusedSeq);
  const rows = resolveRenderedRows({
    scrollTop,
    destinationTop: request?.top ?? null,
    focusedRow: focusedRow === -1 ? null : focusedRow,
    viewportHeight: height,
    rowCount: prompts.length,
  });
  const frameStyle = useMemo(
    () =>
      inlineUnistylesStyle({
        left: position.left - CHAT_OUTLINE_POPOVER_GAP,
        top: position.top,
        height,
      }),
    [height, position.left, position.top],
  );
  const contentStyle = useMemo(
    () => ({
      height: prompts.length * CHAT_OUTLINE_LIST_ROW_HEIGHT + CHAT_OUTLINE_LIST_PADDING_Y * 2,
    }),
    [prompts.length],
  );
  const initialOffset = useMemo(() => ({ x: 0, y: initialTop }), [initialTop]);

  return (
    <OverlayLayerProvider layer={layer}>
      <ActionScope activation={overlay.actionScope}>
        <View
          ref={overlay.ref}
          style={[styles.frame, frameStyle]}
          onPointerEnter={handleListGapEnter}
          onPointerLeave={handleListLeave}
        >
          <View
            testID="chat-outline-list"
            style={styles.surface}
            collapsable={false}
            onPointerEnter={handlePointerEnter}
          >
            <ScrollView
              ref={scrollerRef}
              testID="chat-outline-list-scroll"
              accessibilityRole={LISTBOX_ROLE}
              aria-label="Conversation prompts"
              style={styles.scroller}
              contentContainerStyle={contentStyle}
              contentOffset={initialOffset}
              onScroll={handleScroll}
              scrollEventThrottle={1}
            >
              {rows.map(({ index, takesFocus }) => {
                const prompt = prompts[index];
                if (!prompt) return null;
                return (
                  <ChatOutlineRow
                    key={prompt.seq}
                    outline={outline}
                    prompt={prompt}
                    index={index}
                    takesFocus={takesFocus}
                    activePrompt={activePrompt}
                    emphasis={resolveEmphasis(index, scrubbed)}
                    onFocus={handleRowFocus}
                    onBlur={handleRowBlur}
                    onSelect={handleSelect}
                    onSchedulePrefetch={onSchedulePrefetch}
                    onImmediatePrefetch={onImmediatePrefetch}
                    onCancelPrefetch={onCancelPrefetch}
                  />
                );
              })}
            </ScrollView>
          </View>
        </View>
      </ActionScope>
    </OverlayLayerProvider>
  );
}

/** While scrubbing, the pointed tick's prompts stand out and the rest step back. */
type RowEmphasis = "normal" | "pointed" | "dimmed";

function resolveEmphasis(
  index: number,
  scrubbed: { start: number; end: number } | null,
): RowEmphasis {
  if (scrubbed === null) return "normal";
  return index >= scrubbed.start && index < scrubbed.end ? "pointed" : "dimmed";
}

interface ChatOutlineRowProps {
  outline: Outline;
  prompt: ChatOutlinePrompt;
  index: number;
  takesFocus: boolean;
  activePrompt: ActivePromptSource;
  emphasis: RowEmphasis;
  onFocus: (index: number, seq: number) => void;
  onBlur: () => void;
  onSelect: (seq: number) => void;
  onSchedulePrefetch: (seq: number) => void;
  onImmediatePrefetch: (seq: number) => void;
  onCancelPrefetch: () => void;
}

const ChatOutlineRow = memo(function ChatOutlineRow({
  outline,
  prompt,
  index,
  takesFocus,
  activePrompt,
  emphasis,
  onFocus,
  onBlur,
  onSelect,
  onSchedulePrefetch,
  onImmediatePrefetch,
  onCancelPrefetch,
}: ChatOutlineRowProps) {
  const isActive = useIsReadingWithin(outline, activePrompt, index, index + 1);
  const [isFocused, setIsFocused] = useState(false);

  const handlePointerEnter = useCallback(
    (event: RNPointerEvent) => {
      if (event.nativeEvent.pointerType === "touch") return;
      onSchedulePrefetch(prompt.seq);
    },
    [onSchedulePrefetch, prompt.seq],
  );
  const handlePressIn = useCallback(
    () => onImmediatePrefetch(prompt.seq),
    [onImmediatePrefetch, prompt.seq],
  );
  const handlePress = useCallback(() => onSelect(prompt.seq), [onSelect, prompt.seq]);
  const handleFocus = useCallback(
    (event: unknown) => {
      if (!focusCameFromKeyboard(event)) return;
      setIsFocused(true);
      onFocus(index, prompt.seq);
    },
    [index, onFocus, prompt.seq],
  );
  const handleBlur = useCallback(() => {
    setIsFocused(false);
    onBlur();
  }, [onBlur]);

  const placement = useMemo(
    () =>
      inlineUnistylesStyle({
        top: CHAT_OUTLINE_LIST_PADDING_Y + index * CHAT_OUTLINE_LIST_ROW_HEIGHT,
      }),
    [index],
  );
  const rowStyle = useCallback(
    ({ hovered }: { hovered?: boolean }) => [
      styles.row,
      Boolean(hovered) && styles.rowHovered,
      isFocused && styles.rowFocused,
    ],
    [isFocused],
  );
  const renderContent = useCallback(
    ({ hovered }: { hovered?: boolean }) => (
      <>
        <View style={styles.markerSlot}>
          {isActive ? <View style={styles.markerActivePill} /> : null}
        </View>
        <Text
          style={[
            styles.rowTitle,
            emphasis === "dimmed" && styles.rowTitleDimmed,
            (isActive || isFocused || Boolean(hovered) || emphasis === "pointed") &&
              styles.rowTitleHighlighted,
          ]}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {prompt.preview}
        </Text>
        <Text style={styles.rowIndex}>{index + 1}</Text>
      </>
    ),
    [emphasis, index, isActive, isFocused, prompt.preview],
  );

  return (
    <View
      style={[styles.rowSlot, placement]}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={onCancelPrefetch}
    >
      <PressHighlight
        delayPressIn={0}
        onPressIn={handlePressIn}
        onPress={handlePress}
        onFocus={handleFocus}
        onBlur={handleBlur}
        tabIndex={takesFocus ? 0 : -1}
        role="option"
        aria-selected={isActive}
        accessibilityLabel={`${index + 1} of ${outline.prompts.length}: ${prompt.preview}`}
        testID={`chat-outline-list-row-${prompt.seq}`}
        style={rowStyle}
        highlightStyle={styles.rowHovered}
      >
        {renderContent}
      </PressHighlight>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  // Reaches back to the rail, so the pointer crosses to the list without leaving the outline.
  frame: {
    position: "absolute",
    paddingLeft: CHAT_OUTLINE_POPOVER_GAP,
  },
  surface: {
    flex: 1,
    width: CHAT_OUTLINE_LIST_WIDTH,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    ...theme.shadow.md,
  },
  scroller: {
    flex: 1,
  },
  rowSlot: {
    position: "absolute",
    left: 0,
    right: 0,
    height: CHAT_OUTLINE_LIST_ROW_HEIGHT,
  },
  row: {
    flex: 1,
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
