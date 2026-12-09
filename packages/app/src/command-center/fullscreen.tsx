import { useEffect, type ReactNode } from "react";
import { BackHandler, Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { controlHeightForLayout } from "@/components/ui/control-geometry";
import { FloatingBar, floatingBarClearance } from "@/components/ui/floating-bar";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "@/components/ui/floating-control";
import { KeyboardReservation } from "@/keyboard/shift";

/** The scope bar (tabs or a sub-list's Back) is one small control tall; the field sits under it. */
const SCOPE_BAR_HEIGHT = controlHeightForLayout("sm", true);
const BAR_CONTENT_HEIGHT = SCOPE_BAR_HEIGHT + FLOATING_GAP + FLOATING_CONTROL_SIZE;

/**
 * The command center on a phone: the whole screen, results under a floating bar (the scope bar
 * over the search field and close button) that rides the keyboard. It renders in the app tree
 * rather than a modal so the keyboard providers reach it. `children` renders the results with the
 * clearance their end leaves under the bar.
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
      <View style={styles.results}>
        {children(floatingBarClearance(insets.bottom, BAR_CONTENT_HEIGHT))}
        <KeyboardReservation />
      </View>
      <FloatingBar
        bottomInset={insets.bottom}
        contentHeight={BAR_CONTENT_HEIGHT}
        backdrop="surface0"
        ridesKeyboard
        testID="command-center-bar"
      >
        <View style={styles.scopeBar}>{scopeBar}</View>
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
  results: {
    flex: 1,
    minHeight: 0,
  },
  scopeBar: {
    height: SCOPE_BAR_HEIGHT,
    justifyContent: "center",
  },
}));
