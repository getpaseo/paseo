import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Animated,
  Platform,
  type ScrollView,
  type ScrollViewProps,
  View,
  type ViewStyle,
} from "react-native";
import { schedulePostCommitTask } from "./post-commit-task";

// While the stream follows its end, React Native's native content-position keeping holds a
// zero-height view at the bottom of the content still. It runs on the UI thread around each mount,
// so a row that grows or lands at the end scrolls in the same frame it lays out. LegendList's
// `maintainScrollAtEnd` scrolls from JS after the mount, which paints the growth below the viewport
// for a frame or more first.
//
// The anchor has to be the content's first native child: content-position keeping anchors on the
// first child at or after `minIndexForVisible` that reaches into the viewport, and every child
// LegendList renders can be flattened away. Absolute positioning keeps it out of the flow.
//
// A drag owns the offset from the frame it begins, but the pin stays until JS stops following a
// round trip later. The scroll view subclasses in `modules/paseo-scroll` recognise the pin by its
// native ID and skip its correction while the user drags, so a line mounting in those frames grows
// below the rows under the finger.
// While the stream places its initial rows at the end, the scroll view subclasses in
// `modules/paseo-scroll` recognise `paseo-initial-end-pin` and pin `scrollY` to `maxScrollY` in the
// same layout pass where content height updates, skipping the JS `scrollTo` round-trip before
// reveal. Once `onReady` fires, the anchor swaps its native ID in place to `paseo-end-pin`.
const END_PIN_NATIVE_ID = "paseo-end-pin";
const INITIAL_END_PIN_NATIVE_ID = "paseo-initial-end-pin";
const END_ANCHOR_STYLE: ViewStyle = {
  position: "absolute",
  bottom: 0,
  left: 0,
  height: 0,
  width: 0,
};
const END_ANCHOR_POSITION = { minIndexForVisible: 0 };

export type EndPinMode = "off" | "initial" | "following";

/**
 * How the native scroll view places the initial end-anchored frame:
 * - `"none"`: JS scrolls to the end after layout (iOS, web).
 * - `"native"`: the scroll view pins to the end on layout, before LegendList settles (Android).
 * - `"synchronous"`: the scroll view pins to the end synchronously before Frame 1 paints, so
 *   cached history can render visible on Commit 1 (GPUI).
 */
export type InitialEndPinMode = "none" | "native" | "synchronous";

export interface EndPinnedScrollViewProps extends ScrollViewProps {
  endPinMode: EndPinMode;
  children?: ReactNode;
}

export function resolveInitialEndPinMode(os: string): InitialEndPinMode {
  // On iOS, EnrichedMarkdown triggers an async post-mount height update (`requestHeightUpdate` on
  // `oldState == nullptr`), so settling on the first `onContentSizeChange` reveals before the
  // tail row reaches its final height (`5/5` switches jumped by `+140..+470 pt` in live QA).
  // Keep initial native end-pinning active on Android until iOS markdown reports its final height
  // on initial layout. `PaseoScrollViewComponentView.mm` remains accurate and ready once enabled.
  return os === "android" ? "native" : "none";
}

export function getInitialEndPinMode(): InitialEndPinMode {
  return resolveInitialEndPinMode(Platform.OS);
}

type MeasurableContentView = View & {
  getBoundingClientRect?: () => { width: number; height: number };
};

type ScrollViewWithInnerRef = ScrollView & {
  getInnerViewRef?: () => MeasurableContentView | null;
};

/**
 * Reports the committed content size of the initial end-pinned frame in the first JS task after
 * its commit, ahead of deferred passive effects.
 *
 * Fabric computes the ScrollView content layout synchronously during the commit. The native
 * `onContentSizeChange` event (`onLayout`) is delivered by a UI-frame Choreographer tick, so on a
 * workspace switch it can queue behind the content frame mount and behind deferred passive effects,
 * stalling `list_ready` on both first visits and revisits. Reading the committed bounds in an
 * ImmediatePriority task after the commit ends avoids waiting on a UI frame while keeping Commit 1
 * free of synchronous layout-effect state updates.
 */
function useCommittedContentSize(
  isPlacing: boolean,
  onContentSizeChange: ScrollViewProps["onContentSizeChange"],
  scrollRef: RefObject<ScrollView | null>,
): RefObject<View | null> {
  const contentRef = useRef<View>(null);
  const reportRef = useRef(onContentSizeChange);
  reportRef.current = onContentSizeChange;
  useLayoutEffect(() => {
    if (!isPlacing) return;
    return schedulePostCommitTask(() => {
      const content =
        (contentRef.current as MeasurableContentView | null) ??
        (scrollRef.current as ScrollViewWithInnerRef | null)?.getInnerViewRef?.() ??
        null;
      if (!content || typeof content.getBoundingClientRect !== "function") return;
      const { width, height } = content.getBoundingClientRect();
      if (height > 0) {
        reportRef.current?.(width, height);
      }
    });
  });
  return contentRef;
}

export const EndPinnedScrollView = forwardRef<ScrollView, EndPinnedScrollViewProps>(
  function EndPinnedScrollView(
    { endPinMode, children, maintainVisibleContentPosition, ...rest },
    ref,
  ) {
    const localScrollRef = useRef<ScrollView>(null);
    const mergedRef = useCallback(
      (node: ScrollView | null) => {
        localScrollRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [ref],
    );
    const contentRef = useCommittedContentSize(
      endPinMode === "initial",
      rest.onContentSizeChange,
      localScrollRef,
    );
    let anchorNativeId: string | null = null;
    if (endPinMode === "following") {
      anchorNativeId = END_PIN_NATIVE_ID;
    } else if (endPinMode === "initial") {
      anchorNativeId = INITIAL_END_PIN_NATIVE_ID;
    }
    return (
      <Animated.ScrollView
        {...rest}
        ref={mergedRef}
        innerViewRef={contentRef as RefObject<View>}
        maintainVisibleContentPosition={
          endPinMode === "following" ? END_ANCHOR_POSITION : maintainVisibleContentPosition
        }
      >
        {anchorNativeId ? (
          <View
            collapsable={false}
            nativeID={anchorNativeId}
            pointerEvents="none"
            style={END_ANCHOR_STYLE}
          />
        ) : null}
        {children}
      </Animated.ScrollView>
    );
  },
);
