import { useMemo, type ReactNode } from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isIOS } from "@/constants/platform";
import { HeadingControl } from "./heading-control";
import { SettingsInfoTip } from "./settings-info-tip";

interface SettingsGroupProps {
  title: string;
  info?: ReactNode;
  trailing?: ReactNode;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

/**
 * Top-level grouping above one or more SettingsSection blocks. Use when a
 * settings screen has more than one logical area — the group title carries the
 * category, the optional info tooltip explains it, and the inner sections keep
 * their muted iOS-style labels.
 */
export function SettingsGroup({
  title,
  info,
  trailing,
  testID,
  style,
  children,
}: SettingsGroupProps) {
  const groupStyle = useMemo(() => [styles.group, style], [style]);
  return (
    <View style={groupStyle} testID={testID}>
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <Text accessibilityRole={isIOS ? "header" : undefined} style={styles.title}>
            {title}
          </Text>
          {info ? (
            <HeadingControl>
              <SettingsInfoTip
                title={title}
                info={info}
                testID={testID ? `${testID}-info` : undefined}
              />
            </HeadingControl>
          ) : null}
        </View>
        <HeadingControl>{trailing}</HeadingControl>
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  group: {
    marginBottom: theme.spacing[8],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[4],
  },
  titleRow: {
    flexShrink: isIOS ? 1 : 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  title: {
    color: theme.colors.foreground,
    flexShrink: isIOS ? 1 : 0,
    fontSize: isIOS ? theme.fontSize.xl : theme.fontSize.base,
    fontWeight: isIOS ? theme.fontWeight.semibold : theme.fontWeight.normal,
  },
}));
