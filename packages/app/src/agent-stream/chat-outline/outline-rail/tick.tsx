import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Animated,
  Easing,
  // oxlint-disable-next-line paseo/no-raw-pressable -- The pill is the tick's own press and hover feedback.
  Pressable,
  Text,
  View,
  type GestureResponderEvent,
  type PointerEvent as RNPointerEvent,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { focusCameFromKeyboard } from "@/components/ui/focus-origin";
import { hasFinePointer } from "@/hooks/pointer-capabilities";
import { useReducedMotion } from "@/hooks/use-reduced-motion";
import {
  CHAT_OUTLINE_POPOVER_GAP,
  CHAT_OUTLINE_RAIL_WIDTH,
  CHAT_OUTLINE_SLOT_HEIGHT,
} from "../geometry";
import {
  isTouchOutlinePress,
  OUTLINE_MAGNIFY_RADIUS,
  promptTickMagnification,
  type ActivePromptSource,
} from "../model";
import type { OutlineInteraction } from "./interaction";
import type { Outline, OutlineTick } from "./ticks";
import { useIsReadingWithin, useOutlineInteraction } from "./use-outline-state";

const RESTING_PILL = { width: 10, height: 2 };
const ACTIVE_PILL_WIDTH = 18;
const MAGNIFIED_PILL = { width: 26, height: 4 };
const MAGNIFY_MS = 140;
const PREVIEW_WIDTH = 260;
const PREVIEW_HEIGHT = 48;

export interface ChatOutlineTickProps {
  outline: Outline;
  tick: OutlineTick;
  activePrompt: ActivePromptSource;
  interaction: OutlineInteraction;
  onJumpToPrompt: (seq: number) => void;
}

/**
 * Each tick reads its own part of the state: while the chat scrolls, only the tick that stops
 * being active and the one that becomes active re-render.
 */
export const ChatOutlineTick = memo(function ChatOutlineTick({
  outline,
  tick,
  activePrompt,
  interaction,
  onJumpToPrompt,
}: ChatOutlineTickProps) {
  const { index, jumpSeq, preview } = tick;
  const isActive = useIsReadingWithin(outline, activePrompt, tick.start, tick.end);
  const distance = useOutlineInteraction(interaction, ({ attentionTick }) =>
    attentionTick === null
      ? OUTLINE_MAGNIFY_RADIUS
      : Math.min(OUTLINE_MAGNIFY_RADIUS, Math.abs(index - attentionTick)),
  );
  const hasAttention = distance === 0;

  const handlePointerEnter = useCallback(
    (event: RNPointerEvent) => {
      if (event.nativeEvent.pointerType === "touch") return;
      interaction.enterTick(index);
    },
    [index, interaction],
  );
  const handleFocus = useCallback(
    (event: unknown) => {
      if (focusCameFromKeyboard(event)) interaction.focusTick(index);
    },
    [index, interaction],
  );
  const handleBlur = useCallback(() => interaction.blurTick(index), [index, interaction]);
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      if (outline.opensList && isTouchOutlinePress(event, hasFinePointer())) {
        interaction.openListAt(index);
        return;
      }
      onJumpToPrompt(jumpSeq);
      interaction.finishJump();
    },
    [index, interaction, jumpSeq, onJumpToPrompt, outline.opensList],
  );

  return (
    <View style={styles.slot} onPointerEnter={handlePointerEnter}>
      <Pressable
        style={styles.target}
        onPress={handlePress}
        onFocus={handleFocus}
        onBlur={handleBlur}
        accessibilityRole="tab"
        aria-selected={isActive}
        accessibilityLabel={tick.label}
        testID={tick.testID}
      >
        <Pill
          isActive={isActive}
          hasAttention={hasAttention}
          magnification={promptTickMagnification(distance)}
        />
      </Pressable>
      {hasAttention && preview !== null ? (
        <View style={styles.preview} aria-hidden testID="chat-outline-preview">
          <Text style={styles.previewText} numberOfLines={2}>
            {preview}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

interface PillProps {
  isActive: boolean;
  hasAttention: boolean;
  magnification: number;
}

// The pill grows inside a slot that never moves, so magnification cannot pull the hit target out
// from under the pointer. It is animated by React Native because GPUI has no CSS transitions.
function Pill({ isActive, hasAttention, magnification }: PillProps) {
  const reducedMotion = useReducedMotion();
  const growth = reducedMotion ? 0 : magnification;
  const restingWidth = isActive ? ACTIVE_PILL_WIDTH : RESTING_PILL.width;
  const width = restingWidth + growth * (MAGNIFIED_PILL.width - restingWidth);
  const height = RESTING_PILL.height + growth * (MAGNIFIED_PILL.height - RESTING_PILL.height);
  const animatedWidth = useAnimatedLength(width, reducedMotion);
  const animatedHeight = useAnimatedLength(height, reducedMotion);
  const size = useMemo(
    () => ({ width: animatedWidth, height: animatedHeight }),
    [animatedHeight, animatedWidth],
  );

  return (
    <Animated.View style={size}>
      <View
        style={[styles.pill, isActive && styles.pillActive, hasAttention && styles.pillAttention]}
      />
    </Animated.View>
  );
}

function useAnimatedLength(length: number, reducedMotion: boolean): Animated.Value {
  const [value] = useState(() => new Animated.Value(length));
  useEffect(() => {
    if (reducedMotion) {
      value.setValue(length);
      return;
    }
    const animation = Animated.timing(value, {
      toValue: length,
      duration: MAGNIFY_MS,
      easing: Easing.out(Easing.ease),
      useNativeDriver: false,
    });
    animation.start();
    return () => animation.stop();
  }, [length, reducedMotion, value]);
  return value;
}

const styles = StyleSheet.create((theme) => ({
  // Slots tile the rail with no gaps, so every pixel of the column belongs to a prompt even in a
  // pane too short for their resting height.
  slot: {
    width: CHAT_OUTLINE_RAIL_WIDTH,
    flexBasis: CHAT_OUTLINE_SLOT_HEIGHT,
    flexShrink: 1,
  },
  // Pills share one left edge and grow rightward, so magnification reads as a bulge moving with
  // the pointer instead of every tick breathing about its own centre.
  target: {
    width: "100%",
    height: "100%",
    alignItems: "flex-start",
    justifyContent: "center",
    paddingLeft: theme.spacing[1],
    borderRadius: theme.borderRadius.base,
  },
  // At rest the pills use low-emphasis chrome so the column stays readable peripherally without
  // competing with the transcript. Attention is the only foreground state.
  pill: {
    flex: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.treeGuide,
  },
  pillActive: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  pillAttention: {
    backgroundColor: theme.colors.foreground,
  },
  preview: {
    position: "absolute",
    left: CHAT_OUTLINE_RAIL_WIDTH + CHAT_OUTLINE_POPOVER_GAP,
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
