import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import type {
  SidebarFooterIconBadgeTone,
  SidebarFooterIconProps,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { FooterIconButton } from "@/components/sidebar/sidebar-footer-icon-button";
import { DensityIcon } from "@/components/ui/density-icon";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { parsePluginIcon, pluginIconComponent } from "../icons";
import { useSidebarItemFrame } from "./frame";

function badgeToneStyle(tone: SidebarFooterIconBadgeTone) {
  switch (tone) {
    case "default":
      return styles.badgeDefault;
    case "warning":
      return styles.badgeWarning;
    case "danger":
      return styles.badgeDanger;
    case "accent":
      return styles.badgeAccent;
  }
}

export function SidebarFooterIcon({ icon, label, active, onPress, badge }: SidebarFooterIconProps) {
  const {
    anchorTo,
    claimFooterIcon,
    kind,
    offerAnchor,
    releaseAnchor,
    section,
    presentation,
    title,
    testID,
  } = useSidebarItemFrame("SidebarFooterIcon");
  const instanceId = useId();
  const anchorRef = useRef<View | null>(null);

  useLayoutEffect(() => {
    if (section !== "footer" || kind !== "icon") return;
    return claimFooterIcon(instanceId);
  }, [claimFooterIcon, instanceId, kind, section]);

  useEffect(() => {
    const node = anchorRef.current;
    offerAnchor(node);
    return () => releaseAnchor(node);
  }, [offerAnchor, releaseAnchor]);

  const anchorHere = useCallback(() => {
    anchorTo(anchorRef.current);
    return false;
  }, [anchorTo]);

  const handlePress = useCallback(() => {
    anchorTo(anchorRef.current);
    onPress();
  }, [anchorTo, onPress]);

  const Icon = useMemo(
    () => pluginIconComponent(parsePluginIcon("Sidebar footer icon", icon)),
    [icon],
  );
  const resolvedLabel = label?.trim() || title;
  const badgeTextValue = badge?.text.trim() ? badge.text : null;
  const badgeTone: SidebarFooterIconBadgeTone = badge?.tone ?? "accent";
  let spokenBadge = "";
  if (badgeTextValue !== null) {
    if (badge?.accessibilityLabel !== undefined) {
      spokenBadge = badge.accessibilityLabel.trim();
    } else {
      spokenBadge = badgeTextValue.trim();
    }
  }
  const accessibilityLabel = spokenBadge ? `${resolvedLabel}, ${spokenBadge}` : resolvedLabel;
  const badgeText = useMemo(
    () =>
      badgeTextValue ? (
        <Text numberOfLines={1} style={[styles.badge, badgeToneStyle(badgeTone)]}>
          {badgeTextValue}
        </Text>
      ) : null,
    [badgeTextValue, badgeTone],
  );
  const leading = useMemo(
    () => <DensityIcon icon={Icon} size="sm" color="foregroundMuted" />,
    [Icon],
  );
  const iconBadge = useMemo(
    () => (badgeText ? <View style={styles.iconBadge}>{badgeText}</View> : null),
    [badgeText],
  );

  if (section !== "footer" || kind !== "icon") {
    throw new Error("SidebarFooterIcon must render inside addSidebarFooterIcon");
  }

  if (presentation === "inline") {
    return (
      <SidebarHeaderRow
        variant="inline"
        rowRef={anchorRef}
        icon={Icon}
        label={resolvedLabel}
        accessibilityLabel={accessibilityLabel}
        isActive={active}
        onPress={handlePress}
        trailing={badgeText}
        testID={testID}
      />
    );
  }
  if (presentation === "menu") {
    return (
      <View ref={anchorRef} collapsable={false} onStartShouldSetResponderCapture={anchorHere}>
        <DropdownMenuItem
          testID={testID}
          accessibilityLabel={accessibilityLabel}
          leading={leading}
          trailing={badgeText}
          closeOnSelect={false}
          onSelect={handlePress}
        >
          {resolvedLabel}
        </DropdownMenuItem>
      </View>
    );
  }

  return (
    <FooterIconButton
      buttonRef={anchorRef}
      testID={testID}
      label={resolvedLabel}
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
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    textAlign: "center",
  },
  badgeDefault: {
    backgroundColor: theme.colors.surface3,
    color: theme.colors.foreground,
  },
  badgeAccent: {
    backgroundColor: theme.colors.accent,
    color: theme.colors.accentForeground,
  },
  badgeWarning: {
    backgroundColor: theme.colors.statusWarning,
    color: theme.colors.surface0,
  },
  badgeDanger: {
    backgroundColor: theme.colors.destructive,
    color: theme.colors.destructiveForeground,
  },
}));
