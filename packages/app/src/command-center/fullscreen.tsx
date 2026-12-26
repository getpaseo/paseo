import { useEffect, useMemo, type ReactElement, type ReactNode } from "react";
import {
  BackHandler,
  Keyboard,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { FloatingBar, floatingBarClearance } from "@/components/ui/floating-bar";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "@/components/ui/floating-control";
import { HEADER_INNER_HEIGHT_MOBILE } from "@/constants/layout";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useFlickKeyboardDismiss } from "@/keyboard/flick-dismiss";
import { KeyboardLiftReservation, KeyboardTranslateView } from "@/keyboard/shift";
import { useContentAreaPadding } from "@/shell-layout";

/** What the results list takes from the frame. The list is inverted: its near end sits under the bar. */
export interface CommandCenterResultsFrame {
  /** The room the near end leaves under the floating bar. */
  nearEndClearance: number;
  /**
   * Spread on the list: every row stays reachable while the keyboard lifts the list, and a flick
   * toward the far end drops the keyboard.
   */
  list: Pick<
    ScrollViewProps,
    "keyboardDismissMode" | "onScroll" | "onScrollBeginDrag" | "onScrollEndDrag"
  > & {
    /** The list's far end: with the keyboard up, it leaves room to scroll the far-end rows into view. */
    ListFooterComponent: ReactElement;
  };
}

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/**
 * The command center on a phone: the whole screen. The scope bar (tabs or a sub-list's Back) heads
 * it in a solid band under the status bar; the results fill the rest, under a floating bar (the
 * search field and close button). It renders in the app tree rather than a modal so the keyboard
 * providers reach it.
 *
 * The keyboard moves the results and the bar as one view, the way the chat moves its list and
 * composer (docs/agent-stream-disclosure.md): it never resizes the list, so no row lays out during
 * the motion. The band and the results frame stay put, and the frame clips what rises past it; the
 * list's far end keeps room to scroll those rows back into view (`KeyboardLiftReservation`). As in the
 * chat, a flick toward the far end drops the keyboard.
 */
export function CommandCenterFullscreen({
  panelRef,
  onRequestClose,
  scopeBar,
  fieldRow,
  onListScroll,
  onListScrollBeginDrag,
  children,
}: {
  panelRef: (node: unknown) => void;
  onRequestClose: () => void;
  scopeBar: ReactNode;
  fieldRow: ReactNode;
  /** The list's own scroll handlers; the frame adds the keyboard's to them. */
  onListScroll: (event: ScrollEvent) => void;
  onListScrollBeginDrag: (event: ScrollEvent) => void;
  children: (results: CommandCenterResultsFrame) => ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const sidePadding = useContentAreaPadding();
  const frameStyle = useMemo(
    () => [
      styles.frame(insets.top),
      { paddingLeft: sidePadding.left, paddingRight: sidePadding.right },
    ],
    [insets.top, sidePadding.left, sidePadding.right],
  );
  const contentInsets = useMemo(
    () => ({ top: insets.top, bottom: insets.bottom, left: 0, right: 0 }),
    [insets.top, insets.bottom],
  );
  // The list is inverted, so its far end is the content end.
  const keyboardDismiss = useFlickKeyboardDismiss({ farEnd: "end" });
  const onScroll = useStableEvent((event: ScrollEvent) => {
    onListScroll(event);
    keyboardDismiss.onScroll(event);
  });
  const onScrollBeginDrag = useStableEvent((event: ScrollEvent) => {
    onListScrollBeginDrag(event);
    keyboardDismiss.onScrollBeginDrag(event);
  });
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      onRequestClose();
      return true;
    });
    return () => subscription.remove();
  }, [onRequestClose]);
  // The field's keyboard belongs to this frame. Android keeps it up when a focused field
  // unmounts, so it would stay over the sidebar.
  useEffect(() => () => Keyboard.dismiss(), []);
  return (
    <View ref={panelRef} testID="command-center-panel" style={frameStyle}>
      <SafeAreaInsetsContext.Provider value={contentInsets}>
        <View style={styles.scopeBar} testID="command-center-scope-bar">
          {scopeBar}
        </View>
        <View style={styles.results}>
          <KeyboardTranslateView style={LIFTED_STYLE}>
            {children({
              nearEndClearance: floatingBarClearance(
                insets.bottom,
                FLOATING_CONTROL_SIZE,
                CLEARANCE_ABOVE_BAR,
              ),
              list: {
                ListFooterComponent: FAR_END,
                keyboardDismissMode: keyboardDismiss.keyboardDismissMode,
                onScroll,
                onScrollBeginDrag,
                onScrollEndDrag: keyboardDismiss.onScrollEndDrag,
              },
            })}
            <FloatingBar
              bottomInset={insets.bottom}
              contentHeight={FLOATING_CONTROL_SIZE}
              scrimOverhang={CLEARANCE_ABOVE_BAR}
              backdrop="surface0"
              testID="command-center-bar"
            >
              {fieldRow}
            </FloatingBar>
          </KeyboardTranslateView>
        </View>
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}

const CLEARANCE_ABOVE_BAR = FLOATING_GAP;
const FAR_END = <KeyboardLiftReservation />;

// A plain style: it lands on a Reanimated view, which must not carry Unistyles (docs/unistyles.md).
const LIFTED_STYLE = { flex: 1 } as const;

const styles = StyleSheet.create((theme) => ({
  frame: (top: number) => ({
    ...StyleSheet.absoluteFill,
    paddingTop: top,
    backgroundColor: theme.colors.surface0,
  }),
  // In the frame's flow above the results, so no row is ever drawn under it.
  scopeBar: {
    height: HEADER_INNER_HEIGHT_MOBILE,
    justifyContent: "center",
  },
  results: {
    flex: 1,
    minHeight: 0,
    overflow: "hidden",
  },
}));
