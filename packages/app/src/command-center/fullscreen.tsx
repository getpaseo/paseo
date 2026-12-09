import { useEffect, type ReactElement, type ReactNode } from "react";
import { BackHandler, Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { FloatingBar, floatingBarClearance } from "@/components/ui/floating-bar";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import { HEADER_INNER_HEIGHT_MOBILE } from "@/constants/layout";
import { KeyboardReservation, KeyboardTranslateView } from "@/keyboard/shift";

/** The two ends of the results list, which is inverted: its near end sits under the bar. */
export interface CommandCenterListEnds {
  /** The room the near end leaves under the floating bar. */
  nearEndClearance: number;
  /** Renders at the far end, so that end scrolls into view while the keyboard lifts the list. */
  farEnd: ReactElement;
}

/**
 * The command center on a phone: the whole screen. The scope bar (tabs or a sub-list's Back) heads
 * it in a solid band under the status bar; the results fill the rest, under a floating bar (the
 * search field and close button). It renders in the app tree rather than a modal so the keyboard
 * providers reach it.
 *
 * The keyboard moves the results and the bar as one view, the way the chat moves its list and
 * composer (docs/agent-stream-disclosure.md): it never resizes the list, so no row lays out during
 * the motion. The band and the results frame stay put, and the frame clips what rises past it.
 */
export function CommandCenterFullscreen({
  panelRef,
  onRequestClose,
  scopeBar,
  fieldRow,
  children,
}: {
  panelRef: (node: unknown) => void;
  onRequestClose: () => void;
  scopeBar: ReactNode;
  fieldRow: ReactNode;
  children: (ends: CommandCenterListEnds) => ReactNode;
}) {
  const insets = useSafeAreaInsets();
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
    <View ref={panelRef} testID="command-center-panel" style={styles.frame(insets.top)}>
      <View style={styles.scopeBar} testID="command-center-scope-bar">
        {scopeBar}
      </View>
      <View style={styles.results}>
        <KeyboardTranslateView style={LIFTED_STYLE}>
          {children({
            nearEndClearance: floatingBarClearance(insets.bottom, FLOATING_CONTROL_SIZE),
            farEnd: <KeyboardReservation />,
          })}
          <FloatingBar
            bottomInset={insets.bottom}
            contentHeight={FLOATING_CONTROL_SIZE}
            backdrop="surface0"
            testID="command-center-bar"
          >
            {fieldRow}
          </FloatingBar>
        </KeyboardTranslateView>
      </View>
    </View>
  );
}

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
