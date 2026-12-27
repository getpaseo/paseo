import { Children, isValidElement, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isIOS } from "@/constants/platform";
import { settingsStyles } from "@/styles/settings";
import { NestedSettingsRows } from "./row-density";

export function SettingsCardRows({
  children,
  nested = false,
  leadingIcons = false,
}: {
  children: ReactNode;
  nested?: boolean;
  leadingIcons?: boolean;
}) {
  return Children.toArray(children).map((child, index) => {
    const divided = nested || index > 0;
    return (
      <View
        key={isValidElement(child) ? child.key : index}
        style={divided && !isIOS ? settingsStyles.rowBorder : undefined}
      >
        {child}
        {divided && isIOS ? (
          <View pointerEvents="none" style={[styles.separator, leadingIcons && styles.inset]} />
        ) : null}
      </View>
    );
  });
}

/**
 * Rows that belong to the row above them, such as the rows an expanded row reveals or the details
 * a switch turns on. They sit in the same card on a tinted band, laid out as nested rows.
 */
export function SettingsRowChildren({ children }: { children: ReactNode }) {
  return (
    <View style={styles.band}>
      <NestedSettingsRows>
        <SettingsCardRows nested>{children}</SettingsCardRows>
      </NestedSettingsRows>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  separator: {
    position: "absolute",
    top: 0,
    start: theme.spacing[4],
    end: theme.spacing[4],
    height: StyleSheet.hairlineWidth,
    backgroundColor: theme.colors.border,
  },
  inset: {
    start: theme.spacing[4] + theme.iconSize.lg + theme.spacing[3],
  },
  // The rows keep the card's rails; the tint is what groups them under the row above.
  band: {
    backgroundColor: isIOS ? theme.colors.surface1 : theme.colors.surface0,
  },
}));
