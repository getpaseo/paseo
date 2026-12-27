import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  formatAmount,
  formatDisplayPct,
  formatProviderUsageLabel,
  formatResetLabel,
} from "./format";
import { UsageMeter } from "./meter";
import { displayPercent, remainingBalance } from "./model";
import { windowTone } from "./tone";
import type { UsageBalance, UsageTone, UsageWindow } from "./types";
import { useRelativeTimeTick } from "./use-relative-time-tick";

/** The chat menu always shows what is left. The full usage view keeps the user's display setting. */
export function UsageAllowance({
  windows,
  balances,
  retained,
}: {
  windows: readonly UsageWindow[];
  balances: readonly UsageBalance[];
  retained: boolean;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const summary = windows.filter(
    (window) => window.summary && displayPercent(window, "remaining") != null,
  );
  const shown = summary.length > 0 ? summary : windows;
  const now = useRelativeTimeTick({
    enabled:
      shown.some((window) => window.resetsAt != null) ||
      balances.some((balance) => balance.resetsAt != null),
  });
  return (
    <>
      {shown.map((window) => {
        const percent = displayPercent(window, "remaining");
        return (
          <AllowanceRow
            key={window.id}
            label={formatProviderUsageLabel(window.id, window.label, t)}
            reset={formatResetLabel(window.resetsAt, retained, now, t)}
            amount={percent == null ? "—" : formatDisplayPct(percent, "remaining", locale, t)}
            percent={percent}
            tone={windowTone(window)}
          />
        );
      })}
      {balances.map((balance) => {
        const amount = remainingBalance(balance);
        const limit = balance.limit;
        return (
          <AllowanceRow
            key={balance.id}
            label={formatProviderUsageLabel(balance.id, balance.label, t)}
            reset={formatResetLabel(balance.resetsAt, retained, now, t)}
            amount={
              amount == null
                ? "—"
                : t("providerUsage.values.remaining", {
                    amount: formatAmount(amount, balance.unit, locale),
                  })
            }
            percent={amount != null && limit != null && limit > 0 ? (amount / limit) * 100 : null}
            tone={balance.tone ?? "default"}
          />
        );
      })}
    </>
  );
}

function AllowanceRow({
  label,
  reset,
  amount,
  percent,
  tone,
}: {
  label: string;
  reset: string | null;
  amount: string;
  percent: number | null;
  tone: UsageTone;
}) {
  return (
    <View style={styles.row} accessible>
      <View style={styles.line}>
        <Text style={styles.label}>
          {label}
          {reset ? <Text style={styles.reset}>{` · ${reset}`}</Text> : null}
        </Text>
        <Text style={styles.amount}>{amount}</Text>
      </View>
      {percent != null ? <UsageMeter percent={percent} tone={tone} style={styles.meter} /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { gap: theme.spacing[1] },
  line: { flexDirection: "row", alignItems: "baseline", gap: theme.spacing[2] },
  label: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  reset: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  amount: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  meter: { height: 4 },
}));
