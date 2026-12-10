import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Text, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import {
  SIDEBAR_CONTENT_END_INSET,
  sidebarScale,
  scaleSidebarMetric,
  scaleSidebarLayout,
  SIDEBAR_GROUP_LINK_HEIGHT,
  SIDEBAR_ITEM_GAP,
} from "@/components/sidebar/sidebar-metrics";
import { DensityIcon } from "@/components/ui/density-icon";
import { isWeb } from "@/constants/platform";

function linkStyle({
  hovered = false,
  pressed,
}: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.link, hovered && !pressed && styles.linkHovered];
}

/**
 * A small text link at the end of a sidebar group: "Show 3 more", "Show less", "New workspace",
 * "Show all". It spans a row's width and starts on the rail where a row's icon and the section
 * titles start, so its hover and press area matches a row's. Shorter than a row, with small
 * muted text, so it never reads as one more workspace or as a group.
 */
export function SidebarGroupLink({
  label,
  onPress,
  icon,
  accessibilityLabel,
  testID,
}: {
  label: string;
  onPress: () => void;
  icon?: ComponentType<{ size: number; color: string; strokeWidth?: number }>;
  accessibilityLabel?: string;
  testID: string;
}) {
  return (
    <Pressable
      accessibilityRole={isWeb ? undefined : "button"}
      accessibilityLabel={accessibilityLabel ?? label}
      onPress={onPress}
      style={linkStyle}
      highlightStyle={styles.linkPressed}
      testID={testID}
    >
      {({ hovered, pressed }) => {
        const lit = Boolean(hovered) || pressed;
        return (
          <>
            {icon ? (
              <DensityIcon icon={icon} size="xs" color={lit ? "foreground" : "foregroundMuted"} />
            ) : null}
            <Text style={lit ? styles.textLit : styles.text} numberOfLines={1}>
              {label}
            </Text>
          </>
        );
      }}
    </Pressable>
  );
}

/** The link that ends a truncated group: "Show 3 more" while folded, "Show less" while open. */
export function SidebarShowMoreLink({
  expanded,
  hiddenCount,
  onPress,
  testID,
}: {
  expanded: boolean;
  hiddenCount: number;
  onPress: () => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const label = expanded
    ? t("sidebar.workspace.actions.showLess")
    : t("sidebar.workspace.actions.showMoreCount", { count: hiddenCount });
  return <SidebarGroupLink label={label} onPress={onPress} testID={testID} />;
}

const styles = StyleSheet.create((theme) => ({
  // A workspace row's horizontal box, spacing and corner, so the link sits in the rows' rhythm.
  link: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    height: scaleSidebarLayout(SIDEBAR_GROUP_LINK_HEIGHT, sidebarScale(theme.fontSize.base)),
    marginBottom: scaleSidebarMetric(SIDEBAR_ITEM_GAP, sidebarScale(theme.fontSize.base)),
    paddingLeft: theme.spacing[2],
    paddingRight: SIDEBAR_CONTENT_END_INSET,
    borderRadius: theme.borderRadius.lg,
    userSelect: "none",
  },
  linkHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  linkPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  text: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  textLit: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
