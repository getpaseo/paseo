import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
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
import { PressHighlight } from "@/components/ui/press-highlight";
import {
  SkeletonPulse,
  type SkeletonPulseHandle,
  useSkeletonPulse,
} from "@/components/ui/skeleton";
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
const SOURCE_TAG_MAX_WIDTH = 56;
const NO_SOURCES: readonly PinnedUsageSource[] = [];
const ENTRY_ICON_SIZE = { touch: "md", pointer: "sm" } as const;
const errorIconColor = (theme: Theme) => ({ color: theme.colors.statusDanger });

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

const OpenSidebarUsageContext = createContext<(() => void) | null>(null);

interface CachedCopyWidths {
  readonly labels: number;
  readonly compact: number;
  readonly values: number;
}

interface UsageMeasureCache {
  getCopies: (measureKey: string) => CachedCopyWidths | null;
  setCopies: (measureKey: string, widths: CachedCopyWidths) => void;
  getAvailable: () => number | null;
  setAvailable: (width: number) => void;
}

const MAX_CACHED_MEASURE_KEYS = 32;

function createUsageMeasureCache(): UsageMeasureCache {
  const copies = new Map<string, CachedCopyWidths>();
  let lastAvailable: number | null = null;
  return {
    getCopies(measureKey) {
      return copies.get(measureKey) ?? null;
    },
    setCopies(measureKey, widths) {
      if (copies.has(measureKey)) {
        copies.delete(measureKey);
      } else if (copies.size >= MAX_CACHED_MEASURE_KEYS) {
        const oldest = copies.keys().next().value;
        if (oldest !== undefined) copies.delete(oldest);
      }
      copies.set(measureKey, widths);
    },
    getAvailable() {
      return lastAvailable;
    },
    setAvailable(width) {
      lastAvailable = width;
    },
  };
}

const UsageMeasureCacheContext = createContext<UsageMeasureCache | null>(null);

/**
 * One owner for the footer's Usage icon, Usage item, and off-screen measurement cache: opens the
 * Usage modal over the current screen and preserves measured copy widths across child remounts
 * (e.g. fold <-> unfold between phone top strip and docked footer). Nested `UsageSidebarRoot`s
 * inherit the outer cache so `PhoneSidebarChrome` and `SidebarFooter` share one measurement cache.
 */
export function UsageSidebarRoot({ children }: { children: ReactNode }) {
  const inheritedCache = useContext(UsageMeasureCacheContext);
  const [ownCache] = useState(createUsageMeasureCache);
  const measureCache = inheritedCache ?? ownCache;
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const openUsage = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);
  const closeUsage = useCallback(() => setOpen(false), []);
  const unmountUsage = useCallback(() => setMounted(false), []);

  return (
    <UsageMeasureCacheContext.Provider value={measureCache}>
      <OpenSidebarUsageContext.Provider value={openUsage}>
        {children}
        {mounted ? (
          <UsageModal visible={open} onClose={closeUsage} onDismiss={unmountUsage} />
        ) : null}
      </OpenSidebarUsageContext.Provider>
    </UsageMeasureCacheContext.Provider>
  );
}

/** Both sidebar entry points send the same open command. */
export function useOpenSidebarUsage(): () => void {
  const openUsage = useContext(OpenSidebarUsageContext);
  if (!openUsage) throw new Error("Sidebar Usage must be inside UsageSidebarRoot.");
  return openUsage;
}

/** Re-provides the captured `UsageSidebarRoot` opener inside a window-root portal (`VerticalBarSlot`). */
export function SidebarUsageOpenerBridge({
  openUsage,
  children,
}: {
  openUsage: () => void;
  children: ReactNode;
}) {
  return (
    <OpenSidebarUsageContext.Provider value={openUsage}>
      {children}
    </OpenSidebarUsageContext.Provider>
  );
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

type MeasuredCopy = "labels" | "compact" | "values";

/** What the widths are measured for: they count only while they carry the current `measureKey`. */
interface MeasuredContent {
  measureKey: string;
  meterCount: number;
}

interface SummaryMeasures {
  /**
   * The row's width as of the last time it changed the layout, not its width now: it moves with the
   * layout, so a resize that stays within one layout (every pixel of a sidebar drag) leaves the
   * state, and so the render, alone.
   */
  available: number | null;
  labels: MeasuredWidth | null;
  compact: MeasuredWidth | null;
  values: MeasuredWidth | null;
}

type SummaryMeasuresAction =
  | { type: "available"; width: number; content: MeasuredContent }
  | { type: "copy"; copy: MeasuredCopy; measured: MeasuredWidth; available: number | null };

const UNMEASURED_SUMMARY: SummaryMeasures = {
  available: null,
  labels: null,
  compact: null,
  values: null,
};

function currentWidth(measured: MeasuredWidth | null, measureKey: string): number | null {
  return measured?.key === measureKey ? measured.width : null;
}

function isMeasured(measures: SummaryMeasures, measureKey: string): boolean {
  return [measures.labels, measures.compact, measures.values].every(
    (measured) => measured?.key === measureKey,
  );
}

function chooseMeasuredLayout(
  measures: SummaryMeasures,
  { measureKey, meterCount }: MeasuredContent,
): PinnedUsageLayout | null {
  return choosePinnedUsageLayout({
    available: measures.available,
    labelsWidth: currentWidth(measures.labels, measureKey),
    compactWidth: currentWidth(measures.compact, measureKey),
    valuesWidth: currentWidth(measures.values, measureKey),
    meterCount,
  });
}

function reduceSummaryMeasures(
  state: SummaryMeasures,
  action: SummaryMeasuresAction,
): SummaryMeasures {
  if (action.type === "available") {
    if (state.available === action.width) return state;
    const next = { ...state, available: action.width };
    return chooseMeasuredLayout(next, action.content) ===
      chooseMeasuredLayout(state, action.content)
      ? state
      : next;
  }
  const current = state[action.copy];
  const sameCopy = current?.key === action.measured.key && current.width === action.measured.width;
  const sameAvailable = action.available === null || action.available === state.available;
  if (sameCopy && sameAvailable) return state;
  return {
    ...state,
    available: action.available ?? state.available,
    [action.copy]: action.measured,
  };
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
 *
 * The row reports its width at every step of a sidebar resize. Only a width that changes the
 * layout reaches state; the latest width is kept aside, and a copy's report brings state up to it,
 * so the layout never rests on a width the row has left.
 */
function initialSummaryMeasures(
  cache: UsageMeasureCache | null,
  measureKey: string,
): SummaryMeasures {
  if (!cache) return UNMEASURED_SUMMARY;
  const cached = cache.getCopies(measureKey);
  const available = cache.getAvailable();
  if (!cached) {
    return available === null ? UNMEASURED_SUMMARY : { ...UNMEASURED_SUMMARY, available };
  }
  return {
    available,
    labels: { key: measureKey, width: cached.labels },
    compact: { key: measureKey, width: cached.compact },
    values: { key: measureKey, width: cached.values },
  };
}

function useMeasuredSummary(
  sources: readonly PinnedUsageSource[],
  typographyKey: string,
): MeasuredSummary {
  const cache = useContext(UsageMeasureCacheContext);
  const { fontScale } = useWindowDimensions();
  const measureKey = `${fontScale}:${typographyKey}:${pinnedUsageMeasureKey(sources)}`;
  const meterCount = useMemo(
    () =>
      sources.reduce(
        (count, source) => count + source.values.filter((value) => value.meter).length,
        0,
      ),
    [sources],
  );
  const [measures, setMeasures] = useState<SummaryMeasures>(() =>
    initialSummaryMeasures(cache, measureKey),
  );
  const latestAvailable = useRef<number | null>(measures.available);
  const cachedCopies = cache?.getCopies(measureKey) ?? null;
  const resolvedMeasures: SummaryMeasures =
    cachedCopies !== null && !isMeasured(measures, measureKey)
      ? {
          available: measures.available ?? cache?.getAvailable() ?? null,
          labels: { key: measureKey, width: cachedCopies.labels },
          compact: { key: measureKey, width: cachedCopies.compact },
          values: { key: measureKey, width: cachedCopies.values },
        }
      : measures;

  useLayoutEffect(() => {
    if (!cache || !isMeasured(measures, measureKey)) return;
    if (cache.getCopies(measureKey) !== null) return;
    cache.setCopies(measureKey, {
      labels: measures.labels!.width,
      compact: measures.compact!.width,
      values: measures.values!.width,
    });
  }, [cache, measureKey, measures]);

  useLayoutEffect(() => {
    const width = latestAvailable.current;
    if (width === null) return;
    setMeasures((current) => {
      const base =
        cachedCopies !== null && !isMeasured(current, measureKey)
          ? {
              available: current.available,
              labels: { key: measureKey, width: cachedCopies.labels },
              compact: { key: measureKey, width: cachedCopies.compact },
              values: { key: measureKey, width: cachedCopies.values },
            }
          : current;
      return reduceSummaryMeasures(base, {
        type: "available",
        width,
        content: { measureKey, meterCount },
      });
    });
  }, [cachedCopies, measureKey, meterCount]);

  const onAvailableLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = layoutWidth(event);
      latestAvailable.current = width;
      cache?.setAvailable(width);
      setMeasures((current) => {
        const base =
          cachedCopies !== null && !isMeasured(current, measureKey)
            ? {
                available: current.available,
                labels: { key: measureKey, width: cachedCopies.labels },
                compact: { key: measureKey, width: cachedCopies.compact },
                values: { key: measureKey, width: cachedCopies.values },
              }
            : current;
        return reduceSummaryMeasures(base, {
          type: "available",
          width,
          content: { measureKey, meterCount },
        });
      });
    },
    [cache, cachedCopies, measureKey, meterCount],
  );
  const onCopyLayout = useCallback(
    (copy: MeasuredCopy, event: LayoutChangeEvent) => {
      const measured = { key: measureKey, width: layoutWidth(event) };
      const available = latestAvailable.current;
      setMeasures((current) =>
        reduceSummaryMeasures(current, { type: "copy", copy, measured, available }),
      );
    },
    [measureKey],
  );
  const onLabelsLayout = useCallback(
    (event: LayoutChangeEvent) => onCopyLayout("labels", event),
    [onCopyLayout],
  );
  const onCompactLayout = useCallback(
    (event: LayoutChangeEvent) => onCopyLayout("compact", event),
    [onCopyLayout],
  );
  const onValuesLayout = useCallback(
    (event: LayoutChangeEvent) => onCopyLayout("values", event),
    [onCopyLayout],
  );
  const measured = isMeasured(resolvedMeasures, measureKey);
  const layout =
    sources.length > 0 && measured
      ? chooseMeasuredLayout(resolvedMeasures, { measureKey, meterCount })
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
  lines,
}: {
  measure: MeasuredSummary;
  line: SummaryLine | null;
  lines: UsageSummaryLines;
}) {
  const wrapped = line?.layout === "wrapped" || (line === null && lines === 2);
  return (
    <View
      style={wrapped ? styles.wrappedLine : styles.line}
      onLayout={measure.onAvailableLayout}
      pointerEvents="none"
    >
      {line ? <PinnedUsageLine sources={line.sources} layout={line.layout} /> : null}
      {line ? null : <UsageSummarySkeleton lines={lines} />}
    </View>
  );
}

/**
 * Stands in for the summary's lines: on each, an account's icon circle and two meter/value pairs.
 * It overlays the line box, which reserves the lines, so it never sizes the row itself.
 */
function UsageSummarySkeleton({ lines }: { lines: UsageSummaryLines }) {
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.skeleton} pointerEvents="none" aria-hidden testID="sidebar-usage-skeleton">
      <UsageSummarySkeletonLine pulse={pulse} />
      {lines === 2 ? <UsageSummarySkeletonLine pulse={pulse} /> : null}
    </View>
  );
}

function UsageSummarySkeletonLine({ pulse }: { pulse: SkeletonPulseHandle }) {
  return (
    <View style={styles.group}>
      <SkeletonPulse pulse={pulse} style={styles.skeletonIcon} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonMeter, styles.iconGap]} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonValue, styles.skeletonMeterGap]} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonIcon, styles.sourceGap]} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonMeter, styles.iconGap]} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonValue, styles.skeletonMeterGap]} />
    </View>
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
      testID="sidebar-usage-measure"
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
          iconSize={ENTRY_ICON_SIZE}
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
        {entry ? renderEntry : <UsageSummaryLine measure={measure} line={line} lines={lines} />}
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
              {source.tag ? (
                <Text
                  style={styles.sourceTag}
                  numberOfLines={1}
                  testID={measuring ? undefined : "sidebar-usage-source-tag"}
                >
                  {source.tag}
                </Text>
              ) : null}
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
                    <View
                      style={[styles.meterSlot, leadStyle]}
                      testID={measuring ? undefined : "sidebar-usage-meter"}
                    >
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
    minHeight: 2 * SUMMARY_LINE_HEIGHT + SUMMARY_ROW_GAP,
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
  skeleton: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    justifyContent: "center",
    rowGap: SUMMARY_ROW_GAP,
  },
  skeletonIcon: {
    width: SOURCE_ICON_SIZE,
    height: SOURCE_ICON_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  skeletonMeter: {
    width: 18,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  skeletonMeterGap: {
    marginLeft: METER_GAP,
  },
  // About the width of "31%", at the small text's cap height.
  skeletonValue: {
    width: 24,
    height: 10,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surfaceSidebarSelected,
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
  // A long provider name ellipsizes rather than pushing its values off the line.
  sourceTag: {
    maxWidth: SOURCE_TAG_MAX_WIDTH,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: SUMMARY_LINE_HEIGHT,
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
