import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import CircleGauge from "lucide-react-native/icons/circle-gauge";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import {
  Text,
  View,
  type Animated,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarRowLabel } from "@/components/sidebar/sidebar-header-row";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { density } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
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
  usageSummaryRowLines,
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
export function UsageSidebarItem() {
  const { t } = useTranslation();
  const state = useUsageSidebarItemState();
  return (
    <UsageItemButton
      label={t(builtinSidebarNavLabelKey("usage"))}
      state={state}
      errorLabel={t("providerUsage.refreshFailed")}
      onPress={useOpenSidebarUsage()}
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

/**
 * One button for every state, so a press that starts while the item loads lands on the summary or
 * the Usage row it turns into.
 *
 * The summary is one line: each account's icon, then per window a meter and "31% 5h", and per
 * balance "$14/$50 extra". Off-screen copies measure the line with full labels, bare period
 * shorthands, and values alone; the richest layout that fits is shown, and what it leaves out takes
 * no space at all. When even the values alone overflow, they wrap onto a second line, each account
 * whole. Until there are values and a layout is chosen, a placeholder holds the line's place, so
 * the loading state, the measuring frame and the summary are one box that never blanks.
 */
function UsageItemButton({
  label,
  state,
  errorLabel,
  onPress,
}: {
  label: string;
  state: UsageSidebarItemState;
  errorLabel: string;
  onPress: () => void;
}) {
  const entry = state.kind === "entry";
  const sources = state.kind === "summary" ? state.sources : NO_SOURCES;
  // The report list has loaded, so no more sources will join the summary.
  const complete = state.kind === "summary" && state.complete;
  // Each copy's width is tagged with the content it measured. Until all three report for the
  // current content, the layout still rests on the previous content's widths.
  const measureKey = pinnedUsageMeasureKey(sources);
  const [available, setAvailable] = useState<number | null>(null);
  const [labelsWidth, setLabelsWidth] = useState<MeasuredWidth | null>(null);
  const [compactWidth, setCompactWidth] = useState<MeasuredWidth | null>(null);
  const [valuesWidth, setValuesWidth] = useState<MeasuredWidth | null>(null);
  const handleAvailableLayout = useCallback((event: LayoutChangeEvent) => {
    setAvailable(layoutWidth(event));
  }, []);
  const handleLabelsLayout = useCallback(
    (event: LayoutChangeEvent) => setLabelsWidth({ key: measureKey, width: layoutWidth(event) }),
    [measureKey],
  );
  const handleCompactLayout = useCallback(
    (event: LayoutChangeEvent) => setCompactWidth({ key: measureKey, width: layoutWidth(event) }),
    [measureKey],
  );
  const handleValuesLayout = useCallback(
    (event: LayoutChangeEvent) => setValuesWidth({ key: measureKey, width: layoutWidth(event) }),
    [measureKey],
  );
  const measured = [labelsWidth, compactWidth, valuesWidth].every(
    (width) => width?.key === measureKey,
  );
  const reservedLines = useUsageSummaryLines((store) => store.lines);
  const rememberLines = useUsageSummaryLines((store) => store.remember);
  const hasValues = sources.length > 0;
  const layout = hasValues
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
  const measuredLines = layout === null ? null : linesOf(layout);
  const settled = complete && measured;
  let settledLines: UsageSummaryLines | null = settled ? measuredLines : null;
  if (entry) settledLines = 1;
  useEffect(() => {
    if (settledLines !== null) rememberLines(settledLines);
  }, [rememberLines, settledLines]);
  const lines = entry
    ? 1
    : usageSummaryRowLines({ measured: measuredLines, reserved: reservedLines, complete: settled });
  const style = useCallback(
    (pressState: HoverablePressState) => [
      styles.trigger,
      lines === 2 && styles.triggerTwoLines,
      pressState.hovered && styles.triggerHovered,
    ],
    [lines],
  );
  return (
    <PressHighlight
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={hasValues ? pinnedUsageLabel(label, sources, errorLabel) : label}
      aria-busy={!entry && layout === null}
      style={style}
      highlightStyle={styles.triggerPressed}
      testID="sidebar-usage"
    >
      {(pressState: HoverablePressState) => (
        <>
          {entry ? (
            <View style={styles.entry}>
              <SidebarRowLabel
                icon={CircleGauge}
                label={label}
                isHighlighted={pressState.hovered === true}
              />
            </View>
          ) : null}
          {hasValues ? (
            <View
              style={[
                layout === "wrapped" ? styles.wrappedLine : styles.line,
                !layout && styles.unmeasured,
              ]}
              onLayout={handleAvailableLayout}
            >
              <PinnedUsageLine sources={sources} layout={layout ?? "labels"} />
            </View>
          ) : null}
          {layout || entry ? null : <UsageSummarySkeleton lines={reservedLines} />}
          {hasValues ? (
            <View
              // New content remounts the copies, so each reports its width even when unchanged.
              key={measureKey}
              style={styles.measure}
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              aria-hidden
            >
              <View style={styles.measured} onLayout={handleLabelsLayout}>
                <PinnedUsageLine sources={sources} layout="labels" measuring />
              </View>
              <View style={styles.measured} onLayout={handleCompactLayout}>
                <PinnedUsageLine sources={sources} layout="compact" measuring />
              </View>
              <View style={styles.measured} onLayout={handleValuesLayout}>
                <PinnedUsageLine sources={sources} layout="values" measuring />
              </View>
            </View>
          ) : null}
        </>
      )}
    </PressHighlight>
  );
}

/**
 * Stands in for the summary's lines: on each, an account's icon and two values, then a second
 * account. It overlays the row, which reserves the lines, so it never sizes the row itself.
 */
function UsageSummarySkeleton({ lines }: { lines: UsageSummaryLines }) {
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.skeleton} pointerEvents="none" aria-hidden>
      <UsageSummarySkeletonLine pulse={pulse} />
      {lines === 2 ? <UsageSummarySkeletonLine pulse={pulse} /> : null}
    </View>
  );
}

function UsageSummarySkeletonLine({ pulse }: { pulse: Animated.Value }) {
  return (
    <View style={styles.group}>
      <SkeletonPulse pulse={pulse} style={styles.skeletonIcon} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonValue, styles.iconGap]} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonValue, styles.valueGap]} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonIcon, styles.sourceGap]} />
      <SkeletonPulse pulse={pulse} style={[styles.skeletonValue, styles.iconGap]} />
    </View>
  );
}

function valueSuffix(value: PinnedUsageValue, layout: PinnedUsageLayout): string {
  if (layout === "labels" || layout === "meters") return value.shortLabel;
  if (layout === "compact") return value.compactLabel;
  return "";
}

/**
 * On one line the items are direct children of the row, so every meter shares the leftover width
 * equally. Wrapped, each account is one group, so its icon never ends a line apart from its values.
 */
function PinnedUsageLine({
  sources,
  layout,
  measuring = false,
}: {
  sources: readonly PinnedUsageSource[];
  layout: PinnedUsageLayout;
  measuring?: boolean;
}) {
  const wrapped = layout === "wrapped";
  return sources.map((source, sourceIndex) => {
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
  });
}

const styles = StyleSheet.create((theme) => ({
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
  // Still measures the available width, but paints nothing until a layout is chosen.
  unmeasured: {
    opacity: 0,
  },
  skeleton: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    justifyContent: "center",
    rowGap: SUMMARY_ROW_GAP,
    paddingHorizontal: theme.spacing[2],
  },
  skeletonIcon: {
    width: SOURCE_ICON_SIZE,
    height: SOURCE_ICON_SIZE,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  // About the width of "31%", at the small text's cap height.
  skeletonValue: {
    width: 24,
    height: 10,
    borderRadius: theme.borderRadius.sm,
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
