import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import {
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarRowLabel } from "@/components/sidebar/sidebar-header-row";
import { DensityIcon } from "@/components/ui/density-icon";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { density } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useAppSettings } from "@/hooks/use-settings";
import { builtinSidebarNavIcon, builtinSidebarNavLabelKey } from "@/sidebar-nav";
import { useUsageDisplay } from "./display";
import { useSidebarUsageHost } from "./hosts";
import { useUsageHostReports } from "./queries";
import { UsageSourceIcon } from "./source-icon";
import { UsageMeter } from "./meter";
import {
  choosePinnedUsageLayout,
  METER_GAP,
  MIN_METER_WIDTH,
  resolvePinnedUsage,
  pinnedUsageMeasureKey,
  resolveUsageSidebarItem,
  type PinnedUsageLayout,
  type PinnedUsageSource,
  type PinnedUsageValue,
  type UsageSidebarItemState,
} from "./pinned";
import { useUsageSummaryLines, type UsageSummaryLines } from "./summary-lines";
import { UsageModal } from "./usage-modal";

const ThemedTriangleAlert = withUnistyles(TriangleAlert);

// One line of the summary: the small text's line box, which the 14px source icon fits inside.
const SUMMARY_LINE_HEIGHT = 16;
const SUMMARY_ROW_GAP = 4;
const SOURCE_ICON_SIZE = 14;
const NO_SOURCES: readonly PinnedUsageSource[] = [];
const errorIconColor = (theme: Theme) => ({ color: theme.colors.statusDanger });
const usageMenuLeading = (
  <DensityIcon icon={builtinSidebarNavIcon("usage")} size="sm" color="foregroundMuted" />
);

/** What the sidebar Usage item shows, from its host's reports and the user's pins. */
function useUsageSidebarItemState(): UsageSidebarItemState {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const isAppVisible = useAppVisible();
  const host = useSidebarUsageHost();
  const { reports, settled } = useUsageHostReports({
    serverId: host.serverId,
    shouldPoll: active && isAppVisible,
  });
  const { preferences } = useUsageDisplay(reports);
  const sources = useMemo(
    () => resolvePinnedUsage(reports, preferences, t),
    [preferences, reports, t],
  );
  return useMemo(
    () => resolveUsageSidebarItem({ hostPending: host.pending, reportsSettled: settled, sources }),
    [host.pending, settled, sources],
  );
}

/**
 * The sidebar footer's Usage item, shown from the first frame while it is on: a placeholder the
 * size of one summary line until the reports load, then each pinned window's percent and
 * balance's amount under its source's icon, or a plain Usage row when none has data. Every state
 * opens the Usage modal.
 */
function useTypographyKey(): string {
  const {
    settings: { uiBaseFontSize, uiFontFamily },
  } = useAppSettings();
  return `${uiBaseFontSize}:${uiFontFamily ?? ""}`;
}

export function UsageSidebarItem() {
  const { t } = useTranslation();
  const state = useUsageSidebarItemState();
  const openUsage = useOpenSidebarUsage();
  const typographyKey = useTypographyKey();
  return (
    <UsageItemButton
      label={t(builtinSidebarNavLabelKey("usage"))}
      state={state}
      errorLabel={t("providerUsage.refreshFailed")}
      onPress={openUsage}
      typographyKey={typographyKey}
    />
  );
}

/**
 * The phone More sheet's top Usage row: shows the live pinned summary on the menu's label rail
 * (or Loading / plain Usage), with CircleGauge on the leading icon rail and no trailing chevron.
 */
export function UsageMoreMenuItem({ onSelect }: { onSelect: () => void }) {
  const { t } = useTranslation();
  const label = t(builtinSidebarNavLabelKey("usage"));
  const errorLabel = t("providerUsage.refreshFailed");
  const state = useUsageSidebarItemState();
  const typographyKey = useTypographyKey();
  const sources = state.kind === "summary" ? state.sources : NO_SOURCES;
  const measure = useMeasuredSummary(sources, typographyKey);
  const { line } = useShownSummary(state, measure.layout);
  const customContent = useMemo(
    () => <UsageSummaryMeasurer sources={sources} measure={measure} line={line} />,
    [line, measure, sources],
  );

  if (state.kind === "entry") {
    return (
      <DropdownMenuItem testID="sidebar-usage" leading={usageMenuLeading} onSelect={onSelect}>
        {label}
      </DropdownMenuItem>
    );
  }

  return (
    <DropdownMenuItem
      testID="sidebar-usage"
      leading={usageMenuLeading}
      onSelect={onSelect}
      accessibilityLabel={line ? pinnedUsageLabel(label, line.sources, errorLabel) : label}
      aria-busy={line === null}
      customContent={customContent}
    />
  );
}

const OpenSidebarUsageContext = createContext<(() => void) | null>(null);

/**
 * One owner for the footer's Usage icon and Usage item: both open the Usage modal over the current
 * screen.
 * The modal mounts on first open and unmounts once it has finished closing, so its host's reports
 * load only while it is shown.
 */
export function UsageSidebarRoot({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const openUsage = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);
  const closeUsage = useCallback(() => setOpen(false), []);
  const unmountUsage = useCallback(() => setMounted(false), []);

  return (
    <OpenSidebarUsageContext.Provider value={openUsage}>
      {children}
      {mounted ? <UsageModal visible={open} onClose={closeUsage} onDismiss={unmountUsage} /> : null}
    </OpenSidebarUsageContext.Provider>
  );
}

/** Both sidebar entry points send the same open command. */
export function useOpenSidebarUsage(): () => void {
  const openUsage = useContext(OpenSidebarUsageContext);
  if (!openUsage) throw new Error("Sidebar Usage must be inside UsageSidebarRoot.");
  return openUsage;
}

function pinnedUsageLabel(
  label: string,
  sources: readonly PinnedUsageSource[],
  errorLabel: string,
): string {
  const values = sources.flatMap((source) => source.values);
  const summary = values.map((value) => value.label).join(", ");
  const error = sources.some((source) => source.hasError) ? `, ${errorLabel}` : "";
  return `${label}: ${summary}${error}`;
}

/** React Native Web adds `hovered` to the press state; native leaves it out. */
type HoverablePressState = PressableStateCallbackType & { hovered?: boolean };

interface MeasuredWidth {
  key: string;
  width: number;
}

function linesOf(layout: PinnedUsageLayout): UsageSummaryLines {
  return layout === "wrapped" ? 2 : 1;
}

function layoutWidth(event: LayoutChangeEvent): number {
  return event.nativeEvent.layout.width;
}

/** A summary the item has measured in full: the sources it shows and how much of each fits. */
interface SummaryLine {
  sources: readonly PinnedUsageSource[];
  layout: PinnedUsageLayout;
}

interface MeasuredSummary {
  /** Changes with the content measured; the copies remount on it so each reports again. */
  measureKey: string;
  /** True once all three off-screen copies have reported their widths for `measureKey`. */
  measured: boolean;
  /** The richest layout that fits `sources`, or null until every copy has measured them. */
  layout: PinnedUsageLayout | null;
  onAvailableLayout: (event: LayoutChangeEvent) => void;
  onLabelsLayout: (event: LayoutChangeEvent) => void;
  onCompactLayout: (event: LayoutChangeEvent) => void;
  onValuesLayout: (event: LayoutChangeEvent) => void;
}

/**
 * The summary's layout for `sources`, from the row's available width and the widths of three
 * off-screen copies. Each copy's width is tagged with the content it measured, so a layout is
 * chosen only once all three report for the current content, never from the previous content's.
 */
function useMeasuredSummary(
  sources: readonly PinnedUsageSource[],
  typographyKey: string,
): MeasuredSummary {
  const { fontScale } = useWindowDimensions();
  const measureKey = `${fontScale}:${typographyKey}:${pinnedUsageMeasureKey(sources)}`;
  const [available, setAvailable] = useState<number | null>(null);
  const [labelsWidth, setLabelsWidth] = useState<MeasuredWidth | null>(null);
  const [compactWidth, setCompactWidth] = useState<MeasuredWidth | null>(null);
  const [valuesWidth, setValuesWidth] = useState<MeasuredWidth | null>(null);
  const onAvailableLayout = useCallback((event: LayoutChangeEvent) => {
    const width = layoutWidth(event);
    setAvailable((current) => (current === width ? current : width));
  }, []);
  const onLabelsLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = layoutWidth(event);
      setLabelsWidth((current) =>
        current?.key === measureKey && current.width === width
          ? current
          : { key: measureKey, width },
      );
    },
    [measureKey],
  );
  const onCompactLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = layoutWidth(event);
      setCompactWidth((current) =>
        current?.key === measureKey && current.width === width
          ? current
          : { key: measureKey, width },
      );
    },
    [measureKey],
  );
  const onValuesLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = layoutWidth(event);
      setValuesWidth((current) =>
        current?.key === measureKey && current.width === width
          ? current
          : { key: measureKey, width },
      );
    },
    [measureKey],
  );
  const measured = [labelsWidth, compactWidth, valuesWidth].every(
    (width) => width?.key === measureKey,
  );
  const layout =
    sources.length > 0 && measured
      ? choosePinnedUsageLayout({
          available,
          labelsWidth: labelsWidth?.width ?? null,
          compactWidth: compactWidth?.width ?? null,
          valuesWidth: valuesWidth?.width ?? null,
          meterCount: sources.reduce(
            (count, source) => count + source.values.filter((value) => value.meter).length,
            0,
          ),
        })
      : null;
  return {
    measureKey,
    measured,
    layout,
    onAvailableLayout,
    onLabelsLayout,
    onCompactLayout,
    onValuesLayout,
  };
}

/**
 * The summary line on screen and the lines the row holds. The line changes only to content that is
 * final: the report list has loaded and the copies have measured that content. Until the first,
 * the row holds the lines the item last settled on; after it, the line on screen stays until its
 * successor is measured. So reports streaming in one by one, or a refresh whose values need
 * another layout, swap the line once, never through partial or clipped frames.
 */
function useShownSummary(
  state: UsageSidebarItemState,
  layout: PinnedUsageLayout | null,
): { line: SummaryLine | null; lines: UsageSummaryLines } {
  const reservedLines = useUsageSummaryLines((store) => store.lines);
  const rememberLines = useUsageSummaryLines((store) => store.remember);
  const summary = state.kind === "summary" ? state : null;
  const finalLine =
    summary?.complete && layout !== null ? { sources: summary.sources, layout } : null;
  const [heldLine, setHeldLine] = useState<SummaryLine | null>(null);
  // Adjusted during render, so a final line is on screen in the frame it is chosen.
  if (finalLine && (heldLine?.sources !== finalLine.sources || heldLine.layout !== layout)) {
    setHeldLine(finalLine);
  }
  // Loading another host, or no pinned value with data: the held line no longer describes it.
  if (!summary && heldLine !== null) setHeldLine(null);
  const line = summary ? (finalLine ?? heldLine) : null;
  let settledLines: UsageSummaryLines | null = finalLine ? linesOf(finalLine.layout) : null;
  if (state.kind === "entry") settledLines = 1;
  useEffect(() => {
    if (settledLines !== null) rememberLines(settledLines);
  }, [rememberLines, settledLines]);
  let lines = reservedLines;
  if (state.kind === "entry") lines = 1;
  else if (line) lines = linesOf(line.layout);
  return { line, lines };
}

function UsageSummaryLine({
  measure,
  line,
}: {
  measure: MeasuredSummary;
  line: SummaryLine | null;
}) {
  const { t } = useTranslation();
  return (
    <>
      {/* Measures the available width from the first frame, so the first final line is
          chosen without waiting for a frame of its own. */}
      <View
        style={line?.layout === "wrapped" ? styles.wrappedLine : styles.line}
        onLayout={measure.onAvailableLayout}
        pointerEvents="none"
      >
        {line ? <PinnedUsageLine sources={line.sources} layout={line.layout} /> : null}
      </View>
      {line ? null : (
        <View style={styles.loading} pointerEvents="none" aria-hidden>
          <Text style={styles.loadingText} numberOfLines={1}>
            {t("providerUsage.loading")}
          </Text>
        </View>
      )}
    </>
  );
}

function UsageSummaryMeasureCopies({
  sources,
  measure,
}: {
  sources: readonly PinnedUsageSource[];
  measure: MeasuredSummary;
}) {
  if (sources.length === 0 || measure.measured) return null;
  return (
    <View
      // Unmount the three hidden measurement copies once widths settle for the current
      // content and font scale (container resizes reuse those cached widths).
      key={measure.measureKey}
      style={styles.measure}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      aria-hidden
    >
      <View style={styles.measured} onLayout={measure.onLabelsLayout}>
        <PinnedUsageLine sources={sources} layout="labels" measuring />
      </View>
      <View style={styles.measured} onLayout={measure.onCompactLayout}>
        <PinnedUsageLine sources={sources} layout="compact" measuring />
      </View>
      <View style={styles.measured} onLayout={measure.onValuesLayout}>
        <PinnedUsageLine sources={sources} layout="values" measuring />
      </View>
    </View>
  );
}

function UsageSummaryMeasurer({
  sources,
  measure,
  line,
}: {
  sources: readonly PinnedUsageSource[];
  measure: MeasuredSummary;
  line: SummaryLine | null;
}) {
  return (
    <>
      <UsageSummaryLine measure={measure} line={line} />
      <UsageSummaryMeasureCopies sources={sources} measure={measure} />
    </>
  );
}

/**
 * One button for every state, so a press that starts while the item loads lands on the summary or
 * the Usage row it turns into.
 *
 * The summary is one line: each account's icon, then per window a meter and "31% 5h", and per
 * balance "$14/$50 extra". Off-screen copies measure the line with full labels, bare period
 * shorthands, and values alone; the richest layout that fits is shown, and what it leaves out takes
 * no space at all. When even the values alone overflow, they wrap onto a second line, each account
 * whole. Until a summary is final, the loading line holds the row (see `useShownSummary`).
 */
export const UsageItemButton = memo(function UsageItemButton({
  label,
  state,
  errorLabel,
  onPress,
  typographyKey = "",
}: {
  label: string;
  state: UsageSidebarItemState;
  errorLabel: string;
  onPress: () => void;
  typographyKey?: string;
}) {
  const entry = state.kind === "entry";
  const sources = state.kind === "summary" ? state.sources : NO_SOURCES;
  const measure = useMeasuredSummary(sources, typographyKey);
  const { line, lines } = useShownSummary(state, measure.layout);
  const style = useCallback(
    (pressState: HoverablePressState) => [
      styles.trigger,
      lines === 2 && styles.triggerTwoLines,
      pressState.hovered && styles.triggerHovered,
    ],
    [lines],
  );
  const renderEntry = useCallback(
    (pressState: HoverablePressState) => (
      // Keep pointer events on PressHighlight itself so a press started during loading
      // survives the transition to `summary` or `entry` without losing its target node.
      <View style={styles.entry} pointerEvents="none">
        <SidebarRowLabel
          icon={builtinSidebarNavIcon("usage")}
          label={label}
          isHighlighted={pressState.hovered === true}
        />
      </View>
    ),
    [label],
  );
  return (
    <View style={styles.container}>
      <PressHighlight
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={line ? pinnedUsageLabel(label, line.sources, errorLabel) : label}
        aria-busy={!entry && line === null}
        style={style}
        highlightStyle={styles.triggerPressed}
        testID="sidebar-usage"
      >
        {entry ? renderEntry : <UsageSummaryLine measure={measure} line={line} />}
      </PressHighlight>
      <UsageSummaryMeasureCopies sources={sources} measure={measure} />
    </View>
  );
});

function valueSuffix(value: PinnedUsageValue, layout: PinnedUsageLayout): string {
  if (layout === "labels" || layout === "meters") return value.shortLabel;
  if (layout === "compact") return value.compactLabel;
  return "";
}

/**
 * On one line the items are direct children of the row, so every meter shares the leftover width
 * equally. Wrapped, each account is one group, so its icon never ends a line apart from its values.
 */
const PinnedUsageLine = memo(function PinnedUsageLine({
  sources,
  layout,
  measuring = false,
}: {
  sources: readonly PinnedUsageSource[];
  layout: PinnedUsageLayout;
  measuring?: boolean;
}) {
  const wrapped = layout === "wrapped";
  return (
    <>
      {sources.map((source, sourceIndex) => {
        const items = (
          <>
            <View
              style={[styles.source, sourceIndex === 0 || wrapped ? null : styles.sourceGap]}
              testID={measuring ? undefined : "sidebar-usage-source"}
            >
              <UsageSourceIcon svg={source.icon} size={SOURCE_ICON_SIZE} />
              {source.hasError ? (
                <ThemedTriangleAlert
                  size={12}
                  uniProps={errorIconColor}
                  testID={measuring ? undefined : "sidebar-usage-error"}
                />
              ) : null}
            </View>
            {source.values.map((value, valueIndex) => {
              const leadStyle = valueIndex === 0 ? styles.iconGap : styles.valueGap;
              const suffix = valueSuffix(value, layout);
              const meter = layout === "meters" ? value.meter : null;
              return (
                <Fragment key={value.key}>
                  {meter ? (
                    <View style={[styles.meterSlot, leadStyle]}>
                      <UsageMeter percent={meter.percent} tone={meter.tone} quiet />
                    </View>
                  ) : null}
                  <Text
                    style={[styles.value, meter ? null : leadStyle]}
                    numberOfLines={1}
                    testID={measuring ? undefined : "sidebar-usage-pinned-value"}
                  >
                    {value.valueText}
                    {suffix === "" ? null : <Text style={styles.valueLabel}>{` ${suffix}`}</Text>}
                  </Text>
                </Fragment>
              );
            })}
          </>
        );
        return wrapped ? (
          <View key={source.key} style={styles.group}>
            {items}
          </View>
        ) : (
          <Fragment key={source.key}>{items}</Fragment>
        );
      })}
    </>
  );
});

const styles = StyleSheet.create((theme) => ({
  container: {
    width: "100%",
    overflow: "hidden",
  },
  trigger: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
    // Same row geometry and leading rail as the sidebar's other rows and the footer icons, so the
    // placeholder, one line of values and the plain Usage row are one height.
    minHeight: density.tightRowHeight,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  // Two lines of values and the gap between them, inside the row's padding.
  triggerTwoLines: {
    minHeight: 2 * SUMMARY_LINE_HEIGHT + SUMMARY_ROW_GAP + 2 * theme.spacing[1],
  },
  triggerHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  // The plain Usage row's icon and label, on the sidebar rows' gap.
  entry: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  line: {
    flex: 1,
    minWidth: 0,
    minHeight: SUMMARY_LINE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  // At most two lines: a third would start below the cap and is cut off. The gaps between groups
  // match the one-line gap between accounts, and no group starts a line indented.
  wrappedLine: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[3],
    rowGap: SUMMARY_ROW_GAP,
    maxHeight: 2 * SUMMARY_LINE_HEIGHT + SUMMARY_ROW_GAP,
    overflow: "hidden",
  },
  group: {
    height: SUMMARY_LINE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
  },
  // Over the row, which reserves the lines, so it never sizes the row itself.
  loading: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    justifyContent: "center",
  },
  loadingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: SUMMARY_LINE_HEIGHT,
  },
  // Wide enough that nothing inside wraps or shrinks; each child reports its natural width.
  measure: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 10_000,
    opacity: 0,
  },
  measured: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
  },
  source: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  sourceGap: {
    marginLeft: theme.spacing[3],
  },
  iconGap: {
    marginLeft: theme.spacing[1.5],
  },
  valueGap: {
    marginLeft: theme.spacing[2],
  },
  // Every slot takes an equal share of the leftover width, so the line fills the row.
  meterSlot: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: MIN_METER_WIDTH,
    marginRight: METER_GAP,
  },
  value: {
    flexShrink: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: SUMMARY_LINE_HEIGHT,
    fontVariant: ["tabular-nums"],
  },
  valueLabel: {
    color: theme.colors.foregroundMuted,
  },
}));
