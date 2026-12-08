import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import { Text, View, type LayoutChangeEvent, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { useUsageDisplay } from "./display";
import { useUsageInSidebar } from "./in-sidebar";
import { useUsageHostId } from "./hosts";
import { useUsageHostReports } from "./queries";
import { UsageSourceIcon } from "./source-icon";
import { UsageMeter } from "./meter";
import {
  choosePinnedUsageLayout,
  METER_GAP,
  MIN_METER_WIDTH,
  resolvePinnedUsage,
  type PinnedUsageLayout,
  type PinnedUsageSource,
  type PinnedUsageValue,
} from "./pinned";
import { UsageModal } from "./usage-modal";

const ThemedTriangleAlert = withUnistyles(TriangleAlert);

// One line of the summary: the small text's line box, which the 14px source icon fits inside.
const SUMMARY_LINE_HEIGHT = 16;
const SUMMARY_ROW_GAP = 4;
const errorIconColor = (theme: Theme) => ({ color: theme.colors.statusDanger });

/** Each pinned value with data on the usage host, under its source; empty while none has. */
export function useUsageSummary(): readonly PinnedUsageSource[] {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const isAppVisible = useAppVisible();
  const { inSidebar } = useUsageInSidebar();
  const serverId = useUsageHostId();
  const reports = useUsageHostReports({
    serverId: inSidebar ? serverId : null,
    shouldPoll: active && inSidebar && isAppVisible,
  });
  const { preferences } = useUsageDisplay(reports);
  return useMemo(() => resolvePinnedUsage(reports, preferences, t), [preferences, reports, t]);
}

/**
 * The sidebar footer's usage entry: each pinned window's percent and balance's amount under its
 * source's icon, and nothing while none has data, since the footer's Usage icon already opens Usage.
 * Pressing it opens the Usage modal.
 */
export function UsageSidebarItem({ sources }: { sources: readonly PinnedUsageSource[] }) {
  const { t } = useTranslation();
  const label = t(builtinSidebarNavLabelKey("usage"));
  const openUsage = useOpenSidebarUsage();
  if (sources.length === 0) return null;
  return (
    <PinnedUsageTrigger
      label={label}
      sources={sources}
      errorLabel={t("providerUsage.refreshFailed")}
      onPress={openUsage}
    />
  );
}

const OpenSidebarUsageContext = createContext<(() => void) | null>(null);

/**
 * One owner for the footer icon and summary: both open the Usage modal over the current screen.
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

function triggerStyle({ hovered }: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.trigger, hovered && styles.triggerHovered];
}

function layoutWidth(event: LayoutChangeEvent): number {
  return event.nativeEvent.layout.width;
}

/**
 * One line: each account's icon, then per window a meter and "31% 5h", and per balance "$14/$50
 * extra". Off-screen copies measure the line with full labels, bare period shorthands, and values
 * alone; the richest layout that fits is shown, and what it leaves out takes no space at all. When
 * even the values alone overflow, they wrap onto a second line, each account whole.
 */
function PinnedUsageTrigger({
  label,
  sources,
  errorLabel,
  onPress,
}: {
  label: string;
  sources: readonly PinnedUsageSource[];
  errorLabel: string;
  onPress: () => void;
}) {
  const [available, setAvailable] = useState<number | null>(null);
  const [labelsWidth, setLabelsWidth] = useState<number | null>(null);
  const [compactWidth, setCompactWidth] = useState<number | null>(null);
  const [valuesWidth, setValuesWidth] = useState<number | null>(null);
  const handleAvailableLayout = useCallback((event: LayoutChangeEvent) => {
    setAvailable(layoutWidth(event));
  }, []);
  const handleLabelsLayout = useCallback((event: LayoutChangeEvent) => {
    setLabelsWidth(layoutWidth(event));
  }, []);
  const handleCompactLayout = useCallback((event: LayoutChangeEvent) => {
    setCompactWidth(layoutWidth(event));
  }, []);
  const handleValuesLayout = useCallback((event: LayoutChangeEvent) => {
    setValuesWidth(layoutWidth(event));
  }, []);
  const layout = choosePinnedUsageLayout({
    available,
    labelsWidth,
    compactWidth,
    valuesWidth,
    meterCount: sources.reduce(
      (count, source) => count + source.values.filter((value) => value.meter).length,
      0,
    ),
  });
  return (
    <PressHighlight
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={pinnedUsageLabel(label, sources, errorLabel)}
      style={triggerStyle}
      highlightStyle={styles.triggerPressed}
      testID="sidebar-usage"
    >
      <View
        style={[
          layout === "wrapped" ? styles.wrappedLine : styles.line,
          !layout && styles.unmeasured,
        ]}
        onLayout={handleAvailableLayout}
      >
        <PinnedUsageLine sources={sources} layout={layout ?? "labels"} />
      </View>
      <View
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
    </PressHighlight>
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
          <UsageSourceIcon svg={source.icon} size={14} />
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
    // Same row geometry and leading rail as Add project and the footer icons.
    minHeight: 28,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  triggerHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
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
