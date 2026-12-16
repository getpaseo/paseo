import type { SidebarFooterIconProps } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { FooterIconButton } from "@/components/sidebar/sidebar-footer-icon-button";
import { DensityIcon } from "@/components/ui/density-icon";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { pluginIconComponent, parseSerializablePluginIcon } from "../icons";
import { useSidebarItemFrame } from "./frame";

export function SidebarFooterIcon({ icon, active, onPress, badge }: SidebarFooterIconProps) {
  const { anchorTo, offerAnchor, releaseAnchor, presentation, title, testID } =
    useSidebarItemFrame("SidebarFooterIcon");
  const anchorRef = useRef<View | null>(null);

  useEffect(() => {
    const node = anchorRef.current;
    offerAnchor(node);
    return () => releaseAnchor(node);
  }, [offerAnchor, releaseAnchor]);

  const handlePress = useCallback(() => {
    anchorTo(anchorRef.current);
    onPress();
  }, [anchorTo, onPress]);

  const Icon = pluginIconComponent(parseSerializablePluginIcon("Sidebar footer icon", icon));
  const accessibilityLabel = badge ? `${title}, ${badge.accessibilityLabel}` : title;
  const text = badge?.text;
  const badgeText = useMemo(
    () =>
      text ? (
        <Text numberOfLines={1} style={styles.badge}>
          {text}
        </Text>
      ) : null,
    [text],
  );
  const leading = useMemo(
    () => <DensityIcon icon={Icon} size="sm" color="foregroundMuted" />,
    [Icon],
  );
  const iconBadge = useMemo(
    () => (badgeText ? <View style={styles.iconBadge}>{badgeText}</View> : null),
    [badgeText],
  );

  if (presentation === "menu") {
    return (
      <View ref={anchorRef} collapsable={false}>
        <DropdownMenuItem
          testID={testID}
          accessibilityLabel={accessibilityLabel}
          active={active}
          leading={leading}
          trailing={badgeText}
          closeOnSelect={false}
          onSelect={handlePress}
        >
          {title}
        </DropdownMenuItem>
      </View>
    );
  }

  return (
    <FooterIconButton
      buttonRef={anchorRef}
      testID={testID}
      label={title}
      accessibilityLabel={accessibilityLabel}
      icon={Icon}
      active={active}
      onPress={handlePress}
      badge={iconBadge}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  iconBadge: {
    pointerEvents: "none",
    position: "absolute",
    top: 0,
    right: 0,
  },
  badge: {
    minWidth: 14,
    maxWidth: 32,
    paddingHorizontal: 3,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    color: theme.colors.accentForeground,
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    textAlign: "center",
  },
}));
