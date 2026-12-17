import Pin from "lucide-react-native/icons/pin";
import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usagePinRowLabel } from "./model";

/** How a card row pins its window or balance to the sidebar Usage item. */
export interface UsagePinProps {
  /** Whether the row pins to the sidebar. When false the row is a plain row. */
  pinnable: boolean;
  pinned: boolean;
  onTogglePin: () => void;
  /** What the row pins, naming the source and row: "Pin Claude Session". */
  pinLabel: string;
  pinTestID: string;
}

/**
 * A usage card row. A pinnable row is itself the pin toggle, a checkbox whose label reads what it
 * pins and then what it shows; the pin glyph in its label line is the only sign of it.
 */
export function UsagePinRow({
  pin,
  value,
  trailing,
  children,
}: {
  pin: UsagePinProps;
  /** What the row shows, read after what it pins. */
  value: string;
  trailing: string | null;
  children: ReactNode;
}) {
  const accessibilityState = useMemo(() => ({ checked: pin.pinned }), [pin.pinned]);
  if (!pin.pinnable) return <View style={styles.row}>{children}</View>;
  return (
    <PressHighlight
      onPress={pin.onTogglePin}
      accessibilityRole="checkbox"
      accessibilityLabel={usagePinRowLabel({ pinLabel: pin.pinLabel, value, trailing })}
      accessibilityState={accessibilityState}
      aria-checked={pin.pinned}
      style={styles.row}
      testID={pin.pinTestID}
    >
      {children}
    </PressHighlight>
  );
}

const ThemedPin = withUnistyles(Pin);

/** Sits last in a pinnable row's label line. */
export function UsagePinGlyph({ pinned }: { pinned: boolean }) {
  const { t } = useTranslation();
  const iconMapping = useMemo(
    () => (theme: { colors: { foreground: string; foregroundMuted: string } }) => ({
      color: pinned ? theme.colors.foreground : theme.colors.foregroundMuted,
      fill: pinned ? theme.colors.foreground : "none",
    }),
    [pinned],
  );
  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <View
          style={styles.pin}
          testID={pinned ? "usage-pin-glyph-pinned" : "usage-pin-glyph-unpinned"}
        >
          <ThemedPin size={12} uniProps={iconMapping} />
        </View>
      </TooltipTrigger>
      <TooltipContent side="top">
        <Text style={styles.tooltipText}>
          {pinned ? t("providerUsage.unpin") : t("providerUsage.pin")}
        </Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { gap: 3, paddingVertical: theme.spacing[1.5] },
  pin: { width: 12, alignItems: "center" },
  tooltipText: { color: theme.colors.popoverForeground, fontSize: theme.fontSize.sm },
}));
