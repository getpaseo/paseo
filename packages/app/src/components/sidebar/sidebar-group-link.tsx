import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Text, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import { bySizing, mapLayout } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import { isWeb } from "@/constants/platform";
import { densityIconBox } from "@/styles/density";

const LINK_PADDING = 6;

function linkStyle({
  hovered = false,
  pressed,
}: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.link, hovered && !pressed && styles.linkHovered];
}

/**
 * A small text link at the end of a sidebar group: "Show 3 more", "Show less", "New workspace",
 * "Show all". It is not a row, so it never reads as one more workspace or as a group. Its text
 * sits on the rows' title rail; the hover fill grows out from the text.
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
  link: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    height: bySizing({ touch: 36, pointer: 24 }),
    // A row's padding, leading icon and gap put its title here; the link's own padding is
    // taken back so its text, not its fill, lands on that rail.
    marginLeft: mapLayout(
      densityIconBox("md"),
      (icon) => theme.spacing[2] + icon + theme.spacing[2] - LINK_PADDING,
    ),
    marginBottom: theme.spacing[1],
    paddingHorizontal: LINK_PADDING,
    borderRadius: theme.borderRadius.md,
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
