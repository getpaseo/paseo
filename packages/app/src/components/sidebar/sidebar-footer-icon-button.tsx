import { useMemo, type ReactNode, type RefObject } from "react";
// oxlint-disable-next-line paseo/no-raw-pressable -- Sidebar footer buttons draw their own interaction highlight.
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Icon, type IconComponent, type IconName } from "@/components/ui/icon";
import { iconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { useShortcutKeys } from "@/keyboard";
import { density } from "@/styles/density";
import {
  SidebarFooterIconHighlight,
  useSidebarFooterIconChrome,
} from "./sidebar-footer-icon-highlight";

export function FooterIconButton({
  buttonRef,
  onPress,
  testID,
  label,
  icon,
  iconSizeAdjustment = 0,
  shortcutKeys,
  active,
  badge,
  accessibilityLabel = label,
}: {
  onPress: () => void;
  testID: string;
  label: string;
  /** An app icon by name, or a plugin's own component. */
  icon: IconName | IconComponent;
  active?: boolean;
  badge?: ReactNode;
  accessibilityLabel?: string;
  /** Only for a glyph that reads larger than the others at the same size. Pills ignore it. */
  iconSizeAdjustment?: number;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
  buttonRef?: RefObject<View | null>;
}) {
  const chrome = useSidebarFooterIconChrome({ bareStyle: styles.footerIconButton, active });
  const source = typeof icon === "string" ? { name: icon } : { glyph: icon };
  const accessibilityState = useMemo(() => ({ selected: active }), [active]);
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Pressable
          ref={buttonRef}
          style={chrome.style}
          hitSlop={chrome.hitSlop}
          testID={testID}
          nativeID={testID}
          collapsable={false}
          accessible
          accessibilityLabel={accessibilityLabel}
          accessibilityState={accessibilityState}
          aria-selected={Boolean(active)}
          accessibilityRole="button"
          onPress={onPress}
        >
          {({ hovered, pressed }) => (
            <>
              {chrome.showBareHighlight ? (
                <SidebarFooterIconHighlight visible={pressed || Boolean(active)} />
              ) : null}
              <Icon
                {...source}
                bareSize={iconButtonChromeGlyphSize("large") + iconSizeAdjustment}
                tone={hovered || active ? "foreground" : undefined}
              />
              {badge}
            </>
          )}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8} testID={`${testID}-tooltip`}>
        <IconTooltipContent label={label} shortcutKeys={shortcutKeys} />
      </TooltipContent>
    </Tooltip>
  );
}

export function IconTooltipContent({
  label,
  shortcutKeys,
}: {
  label: string;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
}) {
  return (
    <View style={styles.tooltipRow}>
      <Text style={styles.tooltipText}>{label}</Text>
      {shortcutKeys ? <Shortcut chord={shortcutKeys} /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  footerIconButton: {
    width: density.iconButton,
    height: density.iconButton,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[1],
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
