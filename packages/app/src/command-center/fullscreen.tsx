import { useEffect, type ReactNode } from "react";
import { BackHandler, Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { KeyboardReservation, KeyboardTranslateView } from "@/keyboard/shift";

/**
 * The command center on a phone: the whole screen, results above and the bar (tabs and the
 * search field) docked to the bottom, riding the keyboard. It renders in the app tree rather
 * than a modal so the keyboard providers reach it.
 */
export function CommandCenterFullscreen({
  panelRef,
  onRequestClose,
  bar,
  children,
}: {
  panelRef: (node: unknown) => void;
  onRequestClose: () => void;
  bar: ReactNode;
  children: ReactNode;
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
    <View
      ref={panelRef}
      testID="command-center-panel"
      style={styles.frame(insets.top, insets.bottom)}
    >
      <View style={styles.results}>
        {children}
        <KeyboardReservation />
      </View>
      <KeyboardTranslateView>
        <View style={styles.bar}>{bar}</View>
      </KeyboardTranslateView>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: (top: number, bottom: number) => ({
    ...StyleSheet.absoluteFill,
    paddingTop: top,
    paddingBottom: bottom,
    backgroundColor: theme.colors.surface0,
  }),
  results: {
    flex: 1,
    minHeight: 0,
  },
  bar: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
}));
