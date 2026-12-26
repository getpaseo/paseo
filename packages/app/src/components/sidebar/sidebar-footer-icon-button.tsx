import { useMemo, type ComponentProps, type ReactNode, type RefObject } from "react";
// oxlint-disable-next-line paseo/no-raw-pressable -- Sidebar footer buttons draw their own interaction highlight.
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DensityIcon } from "@/components/ui/density-icon";
import {
  useIconButtonChromeHitSlop,
  useIconButtonChromeScope,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { useShortcutKeys } from "@/keyboard";
import { density } from "@/styles/density";
import { SidebarFooterIconHighlight } from "./sidebar-footer-icon-highlight";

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
  icon: ComponentProps<typeof DensityIcon>["icon"];
  active?: boolean;
  badge?: ReactNode;
  accessibilityLabel?: string;
  /** Only for a glyph that reads larger than the others at the same size. */
  iconSizeAdjustment?: number;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
  buttonRef?: RefObject<View | null>;
}) {
  const chromeScope = useIconButtonChromeScope();
  const isPill = chromeScope === "pill";
  const pillStyle = useIconButtonChromeStyle({ size: "large", active });
  const pillHitSlop = useIconButtonChromeHitSlop("large");
  const accessibilityState = useMemo(() => ({ selected: active }), [active]);
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Pressable
          ref={buttonRef}
          style={isPill ? pillStyle : styles.footerIconButton}
          hitSlop={isPill ? pillHitSlop : undefined}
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
              {isPill ? null : <SidebarFooterIconHighlight visible={pressed || Boolean(active)} />}
              <DensityIcon
                icon={icon}
                size="md"
                sizeAdjustment={iconSizeAdjustment}
                color={hovered || active ? "foreground" : "foregroundMuted"}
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
