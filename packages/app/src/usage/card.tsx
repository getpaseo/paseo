import GripVertical from "lucide-react-native/icons/grip-vertical";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type StyleProp, type TextStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  extraMutedIconColorMapping,
  iconButtonChromeGlyphSize,
  smallIconButtonChromeFrameSize,
} from "@/components/ui/icon-button-chrome";
import { DragHandle } from "@/dnd";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { TFunction } from "i18next";
import { useCallback } from "react";
import { UsageAllowance } from "./allowance";
import { UsageBalanceBar } from "./balance-bar";
import type { UsageDisplay } from "./display";
import {
  formatAgo,
  formatProviderUsageLabel,
  formatRetryLabel,
  formatUsageAccountName,
  formatUsageSourceName,
} from "./format";
import { resolveUsageReport, type UsageRefresh } from "./model";
import { canPinBalance } from "./pinned";
import { useReportRefresh } from "./queries";
import { UsageSourceIcon } from "./source-icon";
import type { UsageBalance, UsageReport, UsageReportEntry, UsageWindow } from "./types";
import { UsageWindowBar } from "./window-bar";
import { useRelativeTimeTick } from "./use-relative-time-tick";

function statusText(report: UsageReport, t: TFunction): string | null {
  if (report.status === "available" || report.status === "not_fetched") return null;
  return report.status === "error"
    ? t("providerUsage.status.error")
    : t("providerUsage.status.unavailable");
}

const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedGripVertical = withUnistyles(GripVertical);

/** A card in the user's arrangement: dragged by its handle. */
export interface UsageCardArrangement {
  /** The handle is always there; it shows while the card is hovered or where there is no hover. */
  handleVisible: boolean;
}
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

export function UsageCard({
  serverId,
  agentId,
  entry,
  display,
  pinnable,
  refreshable,
  arrangement,
  variant = "default",
}: {
  serverId: string;
  agentId?: string;
  entry: UsageReportEntry;
  display: UsageDisplay;
  /** Whether each window row pins the window to the sidebar. */
  pinnable: boolean;
  /** Whether the header has a Refresh button. Without one the freshness shows on the card. */
  refreshable: boolean;
  /** Present where the user arranges cards. */
  arrangement?: UsageCardArrangement;
  variant?: "default" | "compact" | "allowance";
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const revealsWithoutHover = useRevealsWithoutHover();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { refresh, refreshState } = useReportRefresh(serverId, entry, agentId);
  // Where there is no hover the freshness is printed on the card; elsewhere the Refresh tooltip.
  const showsFreshnessInline = revealsWithoutHover || !refreshable;
  const usage = entry.report;
  const status = statusText(usage, t);
  // A failure or acknowledged deferred refresh counts down to its retry time.
  const now = useRelativeTimeTick({
    enabled:
      usage.status === "error" ||
      (usage.status === "available" &&
        entry.refreshDeferred != null &&
        Boolean(entry.deferredRefreshAcknowledged)),
  });
  const report = resolveUsageReport(entry, t, now);
  const sourceName = formatUsageSourceName(entry);
  const { planLabel, successfulAt, retained, deferredRetryAt } = report;

  const containerStyle = useMemo(
    () => [
      styles.container,
      variant === "default" && styles.containerPadded,
      variant === "allowance" && styles.containerAllowance,
    ],
    [variant],
  );
  const dotStyle = useMemo(
    () => [
      styles.statusDot,
      usage.status === "available" && styles.statusDotAvailable,
      usage.status === "error" && styles.statusDotError,
    ],
    [usage.status],
  );

  return (
    <View style={containerStyle} testID={`usage-report-${entry.id}`}>
      <View style={arrangement ? styles.headerWithHandle : styles.header}>
        {arrangement ? (
          <UsageCardDragHandle
            name={formatUsageAccountName(entry)}
            visible={arrangement.handleVisible}
          />
        ) : null}
        <UsageSourceIcon svg={entry.icon ?? null} size={14} />
        {/* A shared card names several providers, which a phone cannot fit on one line. */}
        <Text
          style={styles.name}
          numberOfLines={(entry.providerInstances?.length ?? 0) > 1 ? 2 : 1}
        >
          {sourceName}
        </Text>
        {planLabel ? <StatusBadge label={planLabel} variant="muted" size="xs" /> : null}
        <View style={styles.headerSpacer} />
        {status ? (
          <View style={styles.statusRow}>
            <View style={dotStyle} />
            <Text style={styles.statusLabel}>{status}</Text>
          </View>
        ) : null}
        {refreshable ? (
          <UsageRefreshButton
            sourceName={sourceName}
            successfulAt={successfulAt}
            retained={retained}
            deferredRetryAt={deferredRetryAt}
            refreshState={refreshState}
            disabled={!isConnected}
            onRefresh={refresh}
            compact={isCompact}
          />
        ) : null}
      </View>

      <UsageCardBody
        entry={entry}
        showAllowance={variant === "allowance"}
        display={display}
        pinnable={pinnable}
        report={report}
        showsFreshnessInline={showsFreshnessInline}
        refreshState={refreshState}
      />
    </View>
  );
}

function UsageCardBody({
  entry,
  showAllowance,
  display,
  pinnable,
  report,
  showsFreshnessInline,
  refreshState,
}: {
  entry: UsageReportEntry;
  showAllowance: boolean;
  display: UsageDisplay;
  pinnable: boolean;
  report: ReturnType<typeof resolveUsageReport>;
  showsFreshnessInline: boolean;
  refreshState: UsageRefresh;
}) {
  const { t } = useTranslation();
  const {
    windows,
    balances,
    details,
    retained,
    successfulAt,
    forecastAt,
    messages,
    notice,
    deferredRetryAt,
  } = report;
  const footer = entry.account.label ?? null;
  // A not-fetched report has no successful update to timestamp.
  const showsFreshness = showsFreshnessInline && entry.report.status !== "not_fetched";
  const hasReadings = windows.length > 0 || balances.length > 0;
  return (
    <>
      {notice ? (
        <Text style={styles.notice} testID="usage-notice">
          {notice}
        </Text>
      ) : null}

      {messages.length > 0 ? (
        <Text style={styles.error} testID="usage-login-error">
          {messages.join("\n")}
        </Text>
      ) : null}

      {showAllowance && hasReadings ? (
        <UsageAllowance windows={windows} balances={balances} retained={retained} />
      ) : null}
      {showAllowance && !hasReadings && entry.report.status === "available" ? (
        <Text style={styles.notice}>{t("providerUsage.empty")}</Text>
      ) : null}
      {!showAllowance && hasReadings ? (
        <View style={styles.bars}>
          {windows.map((window) => (
            <CardWindowBar
              key={window.id}
              entry={entry}
              window={window}
              retained={retained}
              forecastAt={forecastAt}
              display={display}
              pinnable={pinnable}
            />
          ))}
          {balances.map((balance) => (
            <CardBalanceBar
              key={balance.id}
              entry={entry}
              balance={balance}
              retained={retained}
              display={display}
              pinnable={pinnable}
            />
          ))}
        </View>
      ) : null}

      {details.length > 0 ? (
        <View style={styles.details}>
          {details.map((detail) => (
            <View key={detail.id} style={styles.detailRow}>
              <Text style={styles.detailLabel} numberOfLines={1}>
                {detail.label}
              </Text>
              <Text style={styles.detailValue} numberOfLines={1}>
                {detail.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {footer || showsFreshness ? (
        <View style={styles.footerRow}>
          <Text style={styles.footer} numberOfLines={1}>
            {footer}
          </Text>
          {showsFreshness ? (
            <UsageFreshness
              successfulAt={successfulAt}
              retained={retained}
              deferredRetryAt={deferredRetryAt}
              style={styles.freshness}
              testID="usage-freshness"
            />
          ) : null}
        </View>
      ) : null}

      {refreshState === "failed" ? (
        <Text style={styles.error} testID="usage-refresh-error">
          {t("providerUsage.refreshFailed")}
        </Text>
      ) : null}
    </>
  );
}

/**
 * Drags the card. It hangs in the card's left padding, so the logo, name and body share one rail
 * and revealing it on hover moves nothing.
 */
function UsageCardDragHandle({ name, visible }: { name: string; visible: boolean }) {
  const { t } = useTranslation();
  return (
    <DragHandle
      accessibilityLabel={t("providerUsage.reorderCard", { source: name })}
      style={visible ? styles.dragHandle : styles.dragHandleHidden}
      testID="usage-card-drag-handle"
    >
      <ThemedGripVertical size={DRAG_GRIP_SIZE} uniProps={extraMutedIconColorMapping} />
    </DragHandle>
  );
}

function CardWindowBar({
  entry,
  window,
  display,
  pinnable,
  retained,
  forecastAt,
}: {
  retained: boolean;
  forecastAt: string | null;
  entry: UsageReportEntry;
  window: UsageWindow;
  display: UsageDisplay;
  pinnable: boolean;
}) {
  const { t } = useTranslation();
  const pin = useMemo(
    () => ({ sourceId: entry.sourceId, windowId: window.id }),
    [entry.sourceId, window.id],
  );
  const { togglePin } = display;
  const toggle = useCallback(() => togglePin(pin), [pin, togglePin]);
  return (
    <UsageWindowBar
      window={window}
      retained={retained}
      forecastAt={forecastAt}
      displayAs={display.displayAs}
      pinnable={pinnable}
      pinned={display.isPinned(pin)}
      onTogglePin={toggle}
      pinLabel={`${t("providerUsage.pin")} ${formatUsageSourceName(entry)} ${formatProviderUsageLabel(window.id, window.label, t)}`}
      pinTestID={`usage-pin-${entry.sourceId}-${window.id}`}
    />
  );
}

function CardBalanceBar({
  entry,
  balance,
  display,
  pinnable,
  retained,
}: {
  entry: UsageReportEntry;
  balance: UsageBalance;
  display: UsageDisplay;
  pinnable: boolean;
  retained: boolean;
}) {
  const { t } = useTranslation();
  const pin = useMemo(
    () => ({ sourceId: entry.sourceId, balanceId: balance.id }),
    [entry.sourceId, balance.id],
  );
  const { togglePin } = display;
  const toggle = useCallback(() => togglePin(pin), [pin, togglePin]);
  return (
    <UsageBalanceBar
      balance={balance}
      retained={retained}
      pinnable={pinnable && canPinBalance(balance)}
      pinned={display.isPinned(pin)}
      onTogglePin={toggle}
      pinLabel={`${t("providerUsage.pin")} ${formatUsageSourceName(entry)} ${formatProviderUsageLabel(balance.id, balance.label, t)}`}
      pinTestID={`usage-pin-${entry.sourceId}-balance-${balance.id}`}
    />
  );
}

/** Refreshes this one report. Its tooltip says when the report on screen was fetched. */
function UsageRefreshButton({
  sourceName,
  successfulAt,
  retained,
  deferredRetryAt,
  refreshState,
  disabled,
  onRefresh,
  compact,
}: {
  sourceName: string;
  successfulAt: string | null;
  retained: boolean;
  deferredRetryAt: string | null;
  refreshState: UsageRefresh;
  disabled: boolean;
  onRefresh: () => void;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const isPending = refreshState === "pending";
  const iconSize = paneContentToolbarIconSize(compact);
  const tooltip = useMemo(
    () =>
      disabled && !isPending ? (
        <Text style={styles.tooltipText}>{t("workspace.terminal.hostDisconnected")}</Text>
      ) : (
        <UsageFreshness
          successfulAt={successfulAt}
          retained={retained}
          deferredRetryAt={deferredRetryAt}
          style={styles.tooltipText}
          testID="usage-freshness-tooltip"
        />
      ),
    [deferredRetryAt, disabled, isPending, retained, successfulAt, t],
  );
  return (
    <ToolbarButton
      label={`${t("providerUsage.refresh")} ${sourceName}`}
      tooltip={tooltip}
      tooltipSide="top"
      compact={compact}
      disabled={isPending || disabled}
      onPress={onRefresh}
      style={compact ? styles.refreshButtonCompact : styles.refreshButton}
      testID="usage-refresh"
    >
      {isPending ? (
        <ThemedLoadingSpinner size={iconSize} uniProps={extraMutedIconColorMapping} />
      ) : (
        <ThemedRotateCw size={iconSize} uniProps={extraMutedIconColorMapping} />
      )}
    </ToolbarButton>
  );
}

/** Its own component so the relative-time clock re-renders one `<Text>`, not the card. */
function UsageFreshness({
  successfulAt,
  retained,
  deferredRetryAt,
  style,
  testID,
}: {
  successfulAt: string | null;
  retained: boolean;
  deferredRetryAt: string | null;
  style: StyleProp<TextStyle>;
  testID: string;
}) {
  const { t } = useTranslation();
  const now = useRelativeTimeTick({ enabled: successfulAt != null || deferredRetryAt != null });
  const relativeTime = formatAgo(successfulAt, now, t);
  const freshness = relativeTime
    ? t(retained ? "providerUsage.timing.lastUpdated" : "providerUsage.timing.updated", {
        relativeTime,
      })
    : t("providerUsage.timing.noSuccessfulUpdate");
  const retryLabel = deferredRetryAt ? formatRetryLabel(deferredRetryAt, now, t) : null;
  return (
    <Text style={style} numberOfLines={1} testID={testID}>
      {retryLabel ? `${freshness} · ${retryLabel}` : freshness}
    </Text>
  );
}

const DRAG_GRIP_SIZE = 14;

// The handle fills the card's left padding beside the header.
function dragHandleSlot(spacing: { 4: number }) {
  return {
    position: "absolute",
    left: 0,
    width: spacing[4],
    top: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  } as const;
}

// The Refresh glyph lands on the card's right rail and the header keeps its text height;
// the button's larger hitbox overhangs both instead of pushing them.
function iconHitboxOverhang(compact: boolean) {
  const overhang =
    (smallIconButtonChromeFrameSize(compact) - iconButtonChromeGlyphSize("small", compact)) / 2;
  return { marginRight: -overhang, marginVertical: -overhang };
}

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[3],
  },
  // The gap is one step under the card padding: window rows add their own vertical padding.
  containerPadded: {
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
  },
  containerAllowance: {
    gap: theme.spacing[2],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // The row reaches into the card's left padding and above and below its text, so the handle
  // there is inside it: Android delivers no touches to a child where it overflows its parent.
  headerWithHandle: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginLeft: -theme.spacing[4],
    paddingLeft: theme.spacing[4],
    marginVertical: -theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  name: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  headerSpacer: {
    flex: 1,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.colors.foregroundMuted,
  },
  statusDotAvailable: {
    backgroundColor: theme.colors.statusSuccess,
  },
  statusDotError: {
    backgroundColor: theme.colors.statusDanger,
  },
  statusLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  // Window and balance rows carry their own vertical padding, which already separates them.
  bars: {
    gap: theme.spacing[1],
  },
  details: {
    gap: theme.spacing[1],
  },
  detailRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  detailLabel: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  detailValue: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  notice: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  error: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  footer: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  freshness: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  tooltipText: {
    color: theme.colors.popoverForeground,
    fontSize: theme.fontSize.sm,
  },
  dragHandle: dragHandleSlot(theme.spacing),
  dragHandleHidden: { ...dragHandleSlot(theme.spacing), opacity: 0 },
  refreshButton: iconHitboxOverhang(false),
  refreshButtonCompact: iconHitboxOverhang(true),
}));
