import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

/**
 * A control on a heading, such as its info tip or the action at its end. It adds no height, so a
 * heading with one is as tall as one without and both sit the same distance from their cards. The
 * control stays centered on the title and its hit area grows past the heading.
 */
export function HeadingControl({ children }: { children: ReactNode }) {
  if (children === null || children === undefined || children === false) return null;
  return <View style={styles.control}>{children}</View>;
}

const styles = StyleSheet.create({
  control: {
    height: 0,
    justifyContent: "center",
    // A long control gives way to the title.
    flexShrink: 1,
  },
});
