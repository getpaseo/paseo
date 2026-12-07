import { ComposerDockBackground } from "./internal/background";
export { ComposerDockBackground } from "./internal/background";
export { ComposerFullscreenBody, ComposerFullscreenFooter } from "./internal/fullscreen";
import { ScrollView } from "@/components/ui/scroll-view";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsCompactFormFactor } from "@/constants/layout";
import { HEADER_INNER_HEIGHT } from "@/constants/layout";
import { resolveContentMaxWidth, useAppSettings } from "@/hooks/use-settings";
import { KeyboardTranslateView } from "@/keyboard/shift";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent, type ViewProps, StyleSheet } from "react-native";
import { StyleSheet as ThemedStyleSheet } from "react-native-unistyles";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  useAnimatedReaction,
  type SharedValue,
} from "react-native-reanimated";
import {
  useKeyboardShift,
  useKeyboardTargetShift,
  useSettledKeyboardHeight,
} from "@/keyboard/shift";
import {
  resolveCenteredClearance,
  resolveComposerBottomPlacement,
  resolveInlineComposerCapacity,
  updateComposerCapacity,
  type ComposerCapacity,
} from "./internal/capacity";
import { SPACING } from "@/styles/theme";
import { useTabletopSplit } from "@/window-layout";

const ViewportSizing = createContext<SharedValue<ComposerCapacity | undefined> | null>(null);

interface ComposerViewportProps extends ViewProps {
  bottomInset?: number;
  keyboardGap?: number;
  centered?: boolean;
  fullscreen?: boolean;
}

/**
 * Measure the stationary space below the header, outside keyboard translation. The
 * capacity bounds the inline composer, so it keeps the inline measurement while
 * fullscreen hides the screen's chrome; exit then lays out at the inline cap at once.
 */
function ComposerViewport({
  children,
  onLayout,
  bottomInset = 0,
  keyboardGap = 0,
  centered = false,
  fullscreen = false,
  ...props
}: ComposerViewportProps) {
  const measuredHeight = useSharedValue(0);
  const sizing = useSharedValue<ComposerCapacity | undefined>(undefined);
  const { layoutShift, bottomInset: safeAreaBottom } = useKeyboardShift();
  useAnimatedReaction(
    () => ({
      height: measuredHeight.value,
      bottomInset,
      safeAreaBottom: safeAreaBottom.value,
      keyboardShift: layoutShift.value,
      keyboardGap,
      centered,
    }),
    (geometry) => {
      if (geometry.height <= 0) return;
      sizing.value = updateComposerCapacity(sizing.value, geometry);
    },
    [],
  );
  const measureViewport = useCallback(
    (event: LayoutChangeEvent) => {
      if (!fullscreen) measuredHeight.value = event.nativeEvent.layout.height;
      onLayout?.(event);
    },
    [fullscreen, measuredHeight, onLayout],
  );

  return (
    <View testID="composer-viewport" {...props} onLayout={measureViewport} collapsable={false}>
      <ViewportSizing.Provider value={sizing}>{children}</ViewportSizing.Provider>
    </View>
  );
}

/** Bound the complete composer slot (tracks and input) to the visible viewport capacity. */
function ComposerViewportContent({ style, ...props }: ViewProps) {
  const sizing = useContext(ViewportSizing);
  if (!sizing) throw new Error("ComposerViewportContent requires ComposerViewport");
  const constraint = useAnimatedStyle(() => ({
    // Only viewport changes and keyboard start/end events trigger layout. Motion
    // stays in KeyboardTranslateView and never changes this constraint per frame.
    // Fullscreen styles override it with a static minHeight instead of feeding the mode
    // in here: Reanimated applies a dependency change frames after the React commit,
    // so the fullscreen slot would paint clamped to the inline cap first.
    maxHeight: sizing.value?.capacity,
  }));

  return (
    <Animated.View testID="composer-viewport-content" {...props} style={[style, constraint]} />
  );
}

interface ComposerInputCapProps {
  fullscreen?: boolean;
  children: ReactNode;
}

/**
 * Cap the inline editing box below the dock's viewport capacity so tracks above it
 * (like the queued message list) keep room instead of collapsing when an attachment pill
 * or multi-line draft grows the input.
 */
export function ComposerInputCap({ fullscreen = false, children }: ComposerInputCapProps) {
  const compact = useIsCompactFormFactor();
  const sizing = useContext(ViewportSizing);
  if (!sizing) {
    return (
      <View style={fullscreen ? dockStyles.fullscreenFill : dockStyles.composer}>{children}</View>
    );
  }
  return (
    <ConstrainedComposerInputCap sizing={sizing} compact={compact} fullscreen={fullscreen}>
      {children}
    </ConstrainedComposerInputCap>
  );
}

function ConstrainedComposerInputCap({
  sizing,
  compact,
  fullscreen,
  children,
}: {
  sizing: SharedValue<ComposerCapacity | undefined>;
  compact: boolean;
  fullscreen: boolean;
  children: ReactNode;
}) {
  const constraint = useAnimatedStyle(() => ({
    maxHeight: resolveInlineComposerCapacity(sizing.value?.capacity, compact),
  }));

  return (
    <Animated.View
      style={[fullscreen ? dockStyles.fullscreenSurface : dockStyles.composer, constraint]}
    >
      {children}
    </Animated.View>
  );
}

/**
 * The keyboard only needs to move a centered form once it reaches the form's resting bottom.
 * Fullscreen keeps the inline measurements: it does not translate, and re-measuring the
 * fullscreen frame would rebuild the translation from stale keyboard values on enter and
 * correct the form a frame late on exit.
 */
function useCenteredClearance(safeAreaBottom: number, fullscreen: boolean) {
  const [viewportHeight, setViewportHeight] = useState(0);
  const [formBottom, setFormBottom] = useState(0);
  const measureViewport = useCallback(
    (event: LayoutChangeEvent) => {
      if (!fullscreen) setViewportHeight(event.nativeEvent.layout.height);
    },
    [fullscreen],
  );
  const measureForm = useCallback(
    (event: LayoutChangeEvent) => {
      if (fullscreen) return;
      const { y, height } = event.nativeEvent.layout;
      setFormBottom(y + height);
    },
    [fullscreen],
  );
  return {
    value: resolveCenteredClearance({ viewportHeight, safeAreaBottom, formBottom }),
    measureViewport,
    measureForm,
  };
}

/**
 * Fullscreen covers the conversation without resizing it. A resized list corrects its
 * scroll position from JS a few frames after the layout, so leaving fullscreen would
 * paint the conversation at a stale offset first.
 */
function useInlineSlotReservation(fullscreen: boolean) {
  const [height, setHeight] = useState(0);
  const measureSlot = useCallback(
    (event: LayoutChangeEvent) => {
      if (!fullscreen) setHeight(event.nativeEvent.layout.height);
    },
    [fullscreen],
  );
  const spacerStyle = useMemo(() => ({ height }), [height]);
  return {
    height,
    measureSlot,
    spacer: fullscreen ? <View style={spacerStyle} /> : null,
  };
}

/**
 * Folded like a laptop, the conversation reads above the fold and the composer rests just below
 * it, where the keyboard opens. Each view moves only once the keyboard reaches it: the composer
 * first rises into the fold, then both rise together. A keyboard taller than the space under the
 * composer would leave it on the crease, so the composer rises above the fold instead and the
 * conversation makes room for it. Without a fold the composer keeps its resting padding and
 * keyboard gap.
 */
function useTabletopDock(input: {
  enabled: boolean;
  composerHeight: number;
  safeAreaBottom: number;
  placement: { restingPadding: number; keyboardGap: number };
}) {
  const { enabled, composerHeight, safeAreaBottom, placement } = input;
  const surface = useTabletopSplit(enabled);
  const split = enabled ? surface.split : null;
  // The target leads an opening keyboard; the settled height holds a closing one until it is gone.
  const keyboardShift = Math.max(
    useKeyboardTargetShift(),
    useSettledKeyboardHeight() - safeAreaBottom,
  );
  const deckStyle = useMemo(
    () => (split ? { height: split.gap + split.deckHeight, paddingTop: split.gap } : null),
    [split],
  );
  if (!split) {
    return {
      surface,
      deckStyle,
      conversation: { bottomClearance: 0, keyboardGap: placement.keyboardGap },
      composer: { bottomClearance: 0, keyboardGap: placement.keyboardGap },
      restingPadding: placement.restingPadding,
    };
  }
  const composerClearance = Math.max(
    0,
    split.deckHeight - composerHeight - safeAreaBottom - SPACING[4],
  );
  const aboveFold = keyboardShift > composerClearance;
  // Above the fold: rise over the keyboard's first points to rest on the fold, hold there until
  // the keyboard reaches the fold, then ride it.
  const aboveFoldLift = composerHeight + split.gap;
  return {
    surface,
    deckStyle,
    conversation: aboveFold
      ? { bottomClearance: composerClearance + aboveFoldLift, keyboardGap: composerHeight }
      : { bottomClearance: composerClearance + split.gap, keyboardGap: 0 },
    composer: aboveFold
      ? { bottomClearance: composerClearance + aboveFoldLift, keyboardGap: aboveFoldLift }
      : { bottomClearance: composerClearance, keyboardGap: 0 },
    restingPadding: SPACING[2],
  };
}

interface ComposerDockProps {
  children: [ReactNode, ReactNode, ReactNode?];
  centered?: boolean;
  /**
   * Fullscreen is a layout mode of the same mounted composer: the slot fills the
   * stationary viewport over the content and lays out the keyboard itself, so the
   * surface stops translating. The screen that owns the chrome hides it.
   */
  fullscreen?: boolean;
}

/** The stationary viewport, translated surface, and bounded composer are one owner. */
export function ComposerDock({
  children: [content, composer, overlay],
  centered = false,
  fullscreen = false,
}: ComposerDockProps) {
  const insets = useSafeAreaInsets();
  const contentMaxWidth = resolveContentMaxWidth(useAppSettings().settings);
  const centeredClearance = useCenteredClearance(insets.bottom, fullscreen);
  const placement = resolveComposerBottomPlacement({
    safeAreaBottom: insets.bottom,
    contentSpacing: SPACING[4],
  });
  // Preserve the existing centered form's visual balance on tablets.
  const bottomInset = centered ? HEADER_INNER_HEIGHT + 24 : 0;
  const conversationReservation = useInlineSlotReservation(fullscreen);
  const tabletop = useTabletopDock({
    enabled: !centered && !fullscreen,
    composerHeight: conversationReservation.height,
    safeAreaBottom: insets.bottom,
    placement,
  });
  const fullscreenSurface = [
    themedStyles.fullscreenComposer,
    {
      paddingTop: insets.top,
      paddingBottom: insets.bottom,
      paddingLeft: insets.left,
      paddingRight: insets.right,
    },
  ];
  if (centered) {
    // Same tree in both modes. Fullscreen stops centering and translating, hides the
    // setup fields, and lets the composer slot take the whole stationary viewport.
    return (
      <ComposerViewport
        style={
          fullscreen
            ? dockStyles.viewport
            : [dockStyles.centeredViewport, { paddingBottom: bottomInset }]
        }
        bottomInset={bottomInset}
        centered
        fullscreen={fullscreen}
        onLayout={centeredClearance.measureViewport}
      >
        <KeyboardTranslateView
          style={
            fullscreen ? dockStyles.surface : [dockStyles.centered, { maxWidth: contentMaxWidth }]
          }
          enabled={!fullscreen}
          bottomClearance={centeredClearance.value}
          onLayout={centeredClearance.measureForm}
        >
          <ComposerViewportContent
            style={fullscreen ? dockStyles.fullscreenSurface : dockStyles.composer}
          >
            <ScrollView
              style={fullscreen ? dockStyles.hiddenSetup : dockStyles.setup}
              keyboardShouldPersistTaps="handled"
            >
              {content}
            </ScrollView>
            <ComposerViewportContent
              style={fullscreen ? dockStyles.fullscreenSurface : dockStyles.centeredComposer}
            >
              <View style={fullscreen ? fullscreenSurface : dockStyles.centeredComposerSurface}>
                {composer}
              </View>
            </ComposerViewportContent>
          </ComposerViewportContent>
        </KeyboardTranslateView>
        {overlay}
      </ComposerViewport>
    );
  }
  // The conversation and the composer ride the keyboard as two views. Only the composer
  // changes mode, and its view is the one fullscreen resizes on every screen, which is
  // what lands the mode with the layout (see KeyboardTranslateView).
  return (
    <ComposerViewport
      style={dockStyles.viewport}
      keyboardGap={placement.keyboardGap}
      fullscreen={fullscreen}
    >
      <View
        ref={tabletop.surface.ref}
        onLayout={tabletop.surface.onLayout}
        collapsable={false}
        style={dockStyles.surface}
      >
        <KeyboardTranslateView style={dockStyles.surface} {...tabletop.conversation}>
          <View
            testID="composer-dock-content"
            collapsable={false}
            style={dockStyles.content}
            pointerEvents="box-none"
          >
            {/* A responder ancestor intercepts native scroll drags on Android Fabric.
                Only unclaimed background touches may reach this sibling. */}
            <ComposerDockBackground style={StyleSheet.absoluteFill} />
            <View style={dockStyles.content} pointerEvents="box-none">
              {content}
            </View>
          </View>
        </KeyboardTranslateView>
        {conversationReservation.spacer}
        <View pointerEvents="box-none" style={composerDeckStyle(fullscreen, tabletop.deckStyle)}>
          <KeyboardTranslateView
            style={fullscreen ? StyleSheet.absoluteFill : dockStyles.composer}
            enabled={!fullscreen}
            {...tabletop.composer}
          >
            <ComposerViewportContent
              style={fullscreen ? dockStyles.fullscreenSurface : dockStyles.composer}
              onLayout={conversationReservation.measureSlot}
            >
              <View
                style={
                  fullscreen
                    ? fullscreenSurface
                    : [dockStyles.composer, { paddingBottom: tabletop.restingPadding }]
                }
              >
                {composer}
              </View>
            </ComposerViewportContent>
          </KeyboardTranslateView>
        </View>
      </View>
      {overlay}
    </ComposerViewport>
  );
}

/** Fullscreen fills the dock; a tabletop deck holds the composer below the fold. */
function composerDeckStyle(fullscreen: boolean, deckStyle: ViewProps["style"] | null) {
  if (fullscreen) return StyleSheet.absoluteFill;
  return deckStyle ?? dockStyles.passthrough;
}

// Plain React Native styles: these land on Reanimated views, which must not carry
// theme-driven Unistyles (docs/unistyles.md). The content width arrives inline.
const dockStyles = StyleSheet.create({
  viewport: { flex: 1, overflow: "hidden" },
  surface: { flex: 1 },
  content: { flex: 1, justifyContent: "flex-end" },
  composer: { width: "100%", flexShrink: 1 },
  // The composer's normal flow when no tabletop deck holds it; fullscreen fills the dock instead.
  passthrough: { flexShrink: 1 },
  // Yoga applies minHeight after maxHeight, so this fills the viewport over the
  // inline cap that ComposerViewportContent keeps animating.
  fullscreenSurface: { flex: 1, minHeight: "100%" },
  fullscreenFill: { flex: 1, minHeight: 0, width: "100%" },
  centeredViewport: { flex: 1, alignItems: "center", justifyContent: "center" },
  centered: { flexShrink: 1, width: "100%" },
  // Reserve the composer's own capped height before the setup scroll view shrinks.
  centeredComposer: { width: "100%", flexShrink: 0 },
  centeredComposerSurface: { width: "100%", flexShrink: 1 },
  setup: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  hiddenSetup: { display: "none" },
});

// The fullscreen composer paints its own surface, including under the safe areas.
const themedStyles = ThemedStyleSheet.create((theme) => ({
  fullscreenComposer: { flex: 1, backgroundColor: theme.colors.surface1 },
}));
