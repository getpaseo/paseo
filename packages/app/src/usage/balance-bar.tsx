import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { formatProviderUsageLabel, formatResetLabel, formatResetTime } from "./format";
import { UsageMeter } from "./meter";
import { resolveBalance } from "./model";
import { UsagePinGlyph, UsagePinRow, type UsagePinProps } from "./pin-row";
import { UsageDatapointLine } from "./datapoint-line";
import type { UsageBalance } from "./types";
import { useRelativeTimeTick } from "./use-relative-time-tick";

export function UsageBalanceBar({
  balance,
  retained = false,
  ...pin
}: UsagePinProps & {
  balance: UsageBalance;
  retained?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const now = useRelativeTimeTick({ enabled: balance.resetsAt != null });
  const { amountText, usedPct } = resolveBalance(balance, t, i18n.resolvedLanguage);
  const tone = balance.tone ?? "default";
  const resetLabel = formatResetLabel(balance.resetsAt, retained, now, t);
  const resetTime = formatResetTime(balance.resetsAt, now, t);

  const datapoints = [resetLabel, resetTime];
  return (
    <UsagePinRow pin={pin} value={amountText} trailing={datapoints.filter(Boolean).join(" · ")}>
      <View style={styles.labelRow}>
        <Text style={styles.label} numberOfLines={1}>
          {formatProviderUsageLabel(balance.id, balance.label, t)}
        </Text>
        <Text
          style={styles.amount}
          numberOfLines={1}
          ellipsizeMode="tail"
          testID={`provider-usage-balance-${balance.id}-value`}
        >
          {amountText}
        </Text>
        {pin.pinnable ? <UsagePinGlyph pinned={pin.pinned} /> : null}
      </View>
      {usedPct != null ? <UsageMeter percent={usedPct} tone={tone} /> : null}
      <UsageDatapointLine
        datapoints={datapoints}
        testID={`provider-usage-balance-${balance.id}-reset`}
      />
    </UsagePinRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Lines up with a window row's label line, so amounts and pins share the card's right rail.
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  label: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  amount: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
