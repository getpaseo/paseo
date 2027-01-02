import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { View, type LayoutChangeEvent, type PointerEvent as RNPointerEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useWindowExit } from "@/hooks/use-window-exit";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import {
  CHAT_OUTLINE_CAPPED_RAIL_HEIGHT,
  CHAT_OUTLINE_LIST_HEIGHT,
  CHAT_OUTLINE_RAIL_LEFT,
  CHAT_OUTLINE_RAIL_WIDTH,
  CHAT_OUTLINE_SLOT_HEIGHT,
} from "../geometry";
import { computeOutlineListPopoverPosition } from "../model";
import type { ChatOutlineRailProps } from "../rail";
import { createOutlineInteraction } from "./interaction";
import { ChatOutlineList, type ChatOutlineListHandle } from "./list";
import { ChatOutlineTick } from "./tick";
import { buildOutline } from "./ticks";
import { useOutlineInteraction } from "./use-outline-state";
import { useOutsidePress } from "./use-outside-press";
import { useRailWheel, type RailWheelEvent } from "./use-rail-wheel";

const OUTLINE_PREFETCH_DWELL_MS = 65;

/**
 * The conversation at a glance: a tick per prompt with a preview card, or 24 ticks for ranges of
 * prompts with a list that scrubs along with the pointer.
 */
export const ChatOutlineRail = memo(function ChatOutlineRail({
  prompts,
  activePrompt,
  onJumpToPrompt,
  onPrefetchPrompt,
}: ChatOutlineRailProps) {
  const outline = useMemo(() => buildOutline(prompts), [prompts]);
  const [interaction] = useState(createOutlineInteraction);
  const isListOpen = useOutlineInteraction(interaction, ({ list }) => list !== "closed");
  const [paneHeight, setPaneHeight] = useState(CHAT_OUTLINE_LIST_HEIGHT);
  const panelActive = useRetainedPanelActive();
  const outlineRef = useRef<View>(null);
  const railRef = useRef<View>(null);
  const listRef = useRef<ChatOutlineListHandle>(null);
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelPrefetchDwell = useCallback(() => {
    if (prefetchTimerRef.current === null) return;
    clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = null;
  }, []);
  const handleDismiss = useCallback(() => {
    cancelPrefetchDwell();
    interaction.dismiss();
  }, [cancelPrefetchDwell, interaction]);
  const handleSchedulePrefetch = useCallback(
    (seq: number) => {
      cancelPrefetchDwell();
      if (!onPrefetchPrompt) return;
      prefetchTimerRef.current = setTimeout(() => {
        prefetchTimerRef.current = null;
        onPrefetchPrompt(seq);
      }, OUTLINE_PREFETCH_DWELL_MS);
    },
    [cancelPrefetchDwell, onPrefetchPrompt],
  );
  const handleImmediatePrefetch = useCallback(
    (seq: number) => {
      cancelPrefetchDwell();
      onPrefetchPrompt?.(seq);
    },
    [cancelPrefetchDwell, onPrefetchPrompt],
  );
  const handleJump = useCallback(
    (seq: number) => {
      cancelPrefetchDwell();
      onJumpToPrompt(seq);
    },
    [cancelPrefetchDwell, onJumpToPrompt],
  );

  useLayoutEffect(
    () => interaction.setOpensList(outline.opensList),
    [interaction, outline.opensList],
  );
  // A hidden pane gets no pointer events, so the outline would still be open when it shows again.
  useEffect(() => {
    if (!panelActive) handleDismiss();
  }, [handleDismiss, panelActive]);
  useEffect(() => {
    return () => {
      cancelPrefetchDwell();
      interaction.dispose();
    };
  }, [cancelPrefetchDwell, interaction]);
  useWindowExit({ enabled: true, onExit: handleDismiss });
  useOutsidePress({ insideRef: outlineRef, onOutsidePress: handleDismiss });

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { height } = event.nativeEvent.layout;
    if (height > 0) setPaneHeight(height);
  }, []);
  const handlePointerEnter = useCallback(
    ({ nativeEvent }: RNPointerEvent) => {
      if (nativeEvent.pointerType === "touch") return;
      interaction.enterRail({ x: nativeEvent.clientX, y: nativeEvent.clientY });
    },
    [interaction],
  );
  const handlePointerMove = useCallback(
    ({ nativeEvent }: RNPointerEvent) => {
      if (nativeEvent.pointerType === "touch") return;
      interaction.moveOverRail({ x: nativeEvent.clientX, y: nativeEvent.clientY });
    },
    [interaction],
  );
  const handlePointerLeave = useCallback(() => {
    cancelPrefetchDwell();
    interaction.leaveRail();
  }, [cancelPrefetchDwell, interaction]);
  const handleWheel = useCallback(
    (event: RailWheelEvent) => {
      interaction.freeze();
      listRef.current?.scrollByWheel(event);
    },
    [interaction],
  );
  const wheelProps = useRailWheel({ enabled: isListOpen, railRef, onWheel: handleWheel });

  const railStyle = useMemo(
    () => inlineUnistylesStyle({ height: outline.ticks.length * CHAT_OUTLINE_SLOT_HEIGHT }),
    [outline.ticks.length],
  );
  const listPosition = useMemo(
    () =>
      computeOutlineListPopoverPosition({
        railRect: {
          right: CHAT_OUTLINE_RAIL_LEFT + CHAT_OUTLINE_RAIL_WIDTH,
          top: (paneHeight - CHAT_OUTLINE_CAPPED_RAIL_HEIGHT) / 2,
          height: CHAT_OUTLINE_CAPPED_RAIL_HEIGHT,
        },
        viewportRect: { top: 0, bottom: paneHeight },
      }),
    [paneHeight],
  );

  return (
    <View
      ref={outlineRef}
      style={styles.pane}
      pointerEvents="box-none"
      onLayout={handleLayout}
      collapsable={false}
    >
      <View
        ref={railRef}
        style={[styles.rail, railStyle]}
        role="tablist"
        testID="chat-outline-rail"
        onPointerEnter={handlePointerEnter}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        {...wheelProps}
      >
        {outline.ticks.map((tick) => (
          <ChatOutlineTick
            key={tick.testID}
            outline={outline}
            tick={tick}
            activePrompt={activePrompt}
            interaction={interaction}
            onJumpToPrompt={handleJump}
            onSchedulePrefetch={handleSchedulePrefetch}
            onImmediatePrefetch={handleImmediatePrefetch}
            onDismiss={handleDismiss}
          />
        ))}
      </View>
      {isListOpen ? (
        <ChatOutlineList
          ref={listRef}
          outline={outline}
          activePrompt={activePrompt}
          interaction={interaction}
          position={listPosition}
          onJumpToPrompt={handleJump}
          onSchedulePrefetch={handleSchedulePrefetch}
          onImmediatePrefetch={handleImmediatePrefetch}
          onCancelPrefetch={cancelPrefetchDwell}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  // Spans the pane so the outline centres in it, and lets the transcript have every pointer that
  // is not on the outline.
  pane: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: "center",
    zIndex: 2,
  },
  rail: {
    marginLeft: CHAT_OUTLINE_RAIL_LEFT,
    width: CHAT_OUTLINE_RAIL_WIDTH,
    maxHeight: "80%",
  },
});
