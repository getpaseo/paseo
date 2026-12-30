import RotateCw from "lucide-react-native/icons/rotate-cw";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Reads a row's status again, beside its switch. */
export function RefreshButton({
  onPress,
  refreshing,
  disabled,
  testID,
}: {
  onPress: (() => void) | undefined;
  refreshing: boolean;
  disabled: boolean;
  testID: string;
}) {
  const { t } = useTranslation();
  const label = t(refreshing ? "devices.refreshing" : "devices.refresh");
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          leftIcon={RotateCw}
          onPress={onPress}
          loading={refreshing}
          disabled={disabled}
          accessibilityLabel={label}
          testID={testID}
        />
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={6}>
        <Text style={styles.tooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  tooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
