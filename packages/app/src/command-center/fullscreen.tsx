import { useEffect, type ReactNode } from "react";
import { BackHandler, Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { FloatingBar, floatingBarClearance } from "@/components/ui/floating-bar";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import { HEADER_INNER_HEIGHT_MOBILE } from "@/constants/layout";
import { KeyboardReservation } from "@/keyboard/shift";

/**
 * The command center on a phone: the whole screen. The scope bar (tabs or a sub-list's Back) heads
 * it in a solid band under the status bar; the results fill the rest, under a floating bar (the
 * search field and close button) that rides the keyboard. It renders in the app tree rather than
 * a modal so the keyboard providers reach it. `children` renders the results with the clearance
 * their end leaves under the bar.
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
  children: (endClearance: number) => ReactNode;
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
        {children(floatingBarClearance(insets.bottom, FLOATING_CONTROL_SIZE))}
        <KeyboardReservation />
      </View>
      <FloatingBar
        bottomInset={insets.bottom}
        contentHeight={FLOATING_CONTROL_SIZE}
        backdrop="surface0"
        ridesKeyboard
        testID="command-center-bar"
      >
        {fieldRow}
      </FloatingBar>
    </View>
  );
}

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
