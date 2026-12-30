import ChevronRight from "lucide-react-native/icons/chevron-right";
import GripVertical from "lucide-react-native/icons/grip-vertical";
import { useCallback, useMemo, useState, type ReactNode, type Ref } from "react";
import { View, type AccessibilityState, type ViewProps } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { DragHandle } from "@/dnd";
import { ControlSizeProvider } from "@/components/ui/control-size";
import { ExternalLinkLabel } from "@/components/ui/external-link";
import { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { isDrawnWithin } from "@/components/ui/pointer-target";
import { PressRow } from "@/components/ui/press-row";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { useRowCornerStyle } from "./row-corners";
import { useSettingsRowLayout, type SettingsRowLayout } from "./row-density";
import { useRowHeaderMenu, type SettingsRowHeaderMenu } from "./row-header-menu";
import { SettingsRowTitle } from "./row-label";
import { SettingsSelectionMark } from "./selection-mark";

const ThemedChevron = withUnistyles(ChevronRight);
const ThemedGripVertical = withUnistyles(GripVertical);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const hoveredIconColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });

/**
 * What the hint reports beyond its words: work under way (a leading spinner), a fault (a leading
 * red dot and red text), or a value still loading (a placeholder the height of the line).
 */
export type SettingsRowHintStatus = "busy" | "error" | "pending";

/** The grip a row of a `SortableList` is dragged by. It shows when the row's ⋮ does. */
export interface SettingsRowHandle {
  /** Names the grip for assistive tech. */
  label: string;
  /** The row is being dragged. */
  dragging: boolean;
  testID?: string;
}

export interface SettingsRowHeaderProps {
  label: string;
  /** An icon before the label, such as the thing the row opens. */
  leading?: ReactNode;
  /** Shown beside the label, such as a badge. */
  labelAccessory?: ReactNode;
  /** A line under the label saying what the row leads to. */
  hint?: string;
  hintStatus?: SettingsRowHintStatus;
  /** A short status shown before the chevron. */
  summary?: string;
  /** An icon drawn directly before the summary text, such as a provider glyph beside a model name. */
  summaryLeading?: ReactNode;
  /** Passive trailing element (such as a status pill) shown before the chevron; lets presses pass through to the row. */
  trailing?: ReactNode;
  onPress: () => void;
  disabled?: boolean;
  /** What the row leads to is open beside the list the row is in. */
  selected?: boolean;
  /** Cuts the label and hint to a line each instead of wrapping them. */
  oneLine?: boolean;
  /** The row's container. */
  ref?: Ref<View>;
  /** Turns the chevron down, for a row whose children are revealed in place. */
  expanded?: boolean;
  /** The row leaves the app, such as to a docs page: the summary and an outward arrow are drawn as an external link in place of the chevron. */
  external?: boolean;
  /** A control acting on the row's subject in place, such as a switch, before the chevron. */
  control?: ReactNode;
  /** Further actions on the row's subject, before the control; see `useRowHeaderMenu`. */
  menu?: SettingsRowHeaderMenu;
  /** Hangs in the row's leading padding, so it moves nothing in the row. */
  handle?: SettingsRowHandle;
  /** Names the row for assistive tech when the label alone does not say where it leads. */
  accessibilityLabel?: string;
  accessibilityState?: AccessibilityState;
  /** Props React Native Web does not derive from `accessibilityState`, such as `aria-expanded`. */
  webAccessibilityProps?: Record<string, unknown> | null;
  testID?: string;
}

/**
 * The pressable line shared by settings rows that lead somewhere: a label, an optional summary and
 * a trailing chevron. A collapsible row turns the chevron down; a row that opens a sheet keeps it
 * pointing right.
 *
 * It is a `PressRow`, so a control in the row is the row button's sibling. The label, icon and
 * summary stay out of the accessibility tree, where the button's label already names the row; the
 * hint stays readable, since it carries the row's state. Hover is tracked on the row itself, so it
 * holds while the pointer is over the control.
 *
 * The row is as tall as one holding a control whether or not it holds one, so a list where only
 * some rows carry a switch keeps one row height.
 */
export function SettingsRowHeader({
  label,
  leading,
  labelAccessory,
  hint,
  hintStatus,
  summary,
  summaryLeading,
  trailing,
  onPress,
  disabled,
  selected = false,
  oneLine = false,
  ref,
  expanded = false,
  external = false,
  control,
  menu,
  handle,
  accessibilityLabel,
  accessibilityState,
  webAccessibilityProps,
  testID,
}: SettingsRowHeaderProps) {
  const layout = useSettingsRowLayout();
  // A dragged row stays as it was under the pointer; the hover fill also covers the rows it passes.
  const pointer = useRowPointer(handle?.dragging);
  const hovered = pointer.engaged && !disabled;
  const rowMenu = useRowHeaderMenu(menu, pointer.engaged);
  const rowStyle = useMemo(
    () => [layout.row, hovered && styles.hovered, selected && styles.selected],
    [hovered, layout, selected],
  );
  const selection = useRowSelection(selected, accessibilityState);
  const chevronStyle = useMemo(
    () => [styles.chevron, expanded && styles.chevronExpanded],
    [expanded],
  );
  const cornerStyle = useRowCornerStyle({ rowsBelow: expanded });
  const pressTargetStyle = useMemo(() => [styles.pressTarget, cornerStyle], [cornerStyle]);
  const labelTakesRoom = labelNeedsRoom({ hint, hintStatus, oneLine, summary, trailing });
  const showsChevron = !external && !disabled;
  const contentStyle = labelTakesRoom ? styles.contentRow : styles.labelContent;
  const controlSlot = useMemo(
    () =>
      control ? (
        <View style={styles.control}>
          <ControlSizeProvider size={layout.controlSize}>{control}</ControlSizeProvider>
        </View>
      ) : null,
    [control, layout.controlSize],
  );
  return (
    <PressRow
      ref={ref}
      {...webAccessibilityProps}
      {...selection.webProps}
      decoration={selection.mark}
      style={rowStyle}
      {...pointer.handlers}
      onFocusWithin={rowMenu.onFocus}
      onBlurWithin={rowMenu.onBlur}
      testID={testID}
      accessibilityRole={external ? "link" : "button"}
      accessibilityLabel={accessibilityLabel ?? (summary ? `${label}, ${summary}` : label)}
      accessibilityState={selection.accessibilityState}
      disabled={disabled}
      onPress={onPress}
      pressTargetStyle={pressTargetStyle}
      highlightStyle={styles.pressed}
      contentStyle={contentStyle}
      actions={
        <>
          <RowGrip handle={handle} shown={rowMenu.shown} />
          {rowMenu.button}
          {controlSlot}
        </>
      }
      trailing={
        <>
          {trailing ? (
            <View style={styles.trailingAccessory} {...HIDDEN_FROM_ASSISTIVE_TECH}>
              {trailing}
            </View>
          ) : null}
          <RowTrailing
            external={external}
            hovered={hovered}
            summary={summary}
            summaryLeading={summaryLeading}
            titleStyle={layout.title}
            beforeChevron={showsChevron}
          />
          {showsChevron ? (
            <View style={chevronStyle} {...HIDDEN_FROM_ASSISTIVE_TECH}>
              <ThemedChevron
                size={ICON_SIZE.sm}
                uniProps={hovered ? hoveredIconColorMapping : mutedIconColorMapping}
              />
            </View>
          ) : null}
        </>
      }
      trailingStyle={labelTakesRoom ? styles.hintedTrailingRow : styles.trailingRow}
    >
      {leading ? (
        <View style={styles.leading} {...HIDDEN_FROM_ASSISTIVE_TECH}>
          {leading}
        </View>
      ) : null}
      <View style={styles.labelColumn}>
        <View {...HIDDEN_FROM_ASSISTIVE_TECH}>
          <SettingsRowTitle
            label={label}
            accessory={labelAccessory}
            numberOfLines={oneLine ? 1 : undefined}
          />
        </View>
        <RowHint hint={hint} status={hintStatus} style={layout.hint} oneLine={oneLine} />
      </View>
    </PressRow>
  );
}

/**
 * A hint can be a sentence, and a one-line label has to be cut somewhere, so those rows give the
 * room to the label column and cap the summary. So does a row with nothing beside the label. A label
 * beside a summary keeps its one-line width and the summary truncates in what is left.
 */
function labelNeedsRoom({
  hint,
  hintStatus,
  oneLine,
  summary,
  trailing,
}: Pick<
  SettingsRowHeaderProps,
  "hint" | "hintStatus" | "oneLine" | "summary" | "trailing"
>): boolean {
  if (hint || hintStatus || oneLine) return true;
  return !summary && !trailing;
}

/** Whether the row is pointed at or dragged, and the handlers that track the pointer. */
export function useRowPointer(dragging = false) {
  const [pointerOver, setPointerOver] = useState(false);
  const onPointerEnter = useCallback(() => setPointerOver(true), []);
  const onPointerLeave = useCallback(() => setPointerOver(false), []);
  // Leaving for the row's own open menu is not a leave to React; see `isDrawnWithin`.
  const onPointerMove = useCallback<NonNullable<ViewProps["onPointerMove"]>>(
    (event) => setPointerOver(isDrawnWithin(event.currentTarget, event.target)),
    [],
  );
  const handlers = useMemo(
    () => ({ onPointerEnter, onPointerLeave, onPointerMove }),
    [onPointerEnter, onPointerLeave, onPointerMove],
  );
  return { engaged: pointerOver || dragging, handlers };
}

function RowGrip({ handle, shown }: { handle: SettingsRowHandle | undefined; shown: boolean }) {
  const style = useMemo(() => [styles.grip, !shown && styles.gripHidden], [shown]);
  if (!handle) return null;
  return (
    <DragHandle accessibilityLabel={handle.label} style={style} testID={handle.testID}>
      <ThemedGripVertical size={ICON_SIZE.sm} uniProps={extraMutedIconColorMapping} />
    </DragHandle>
  );
}

// React Native Web does not derive this from `accessibilityState.selected` on a button.
const CURRENT_ROW = { "aria-current": "true" } as const;

/** How a row says it is the selected one, to the eye and to assistive tech. */
export function useRowSelection(selected: boolean, accessibilityState?: AccessibilityState) {
  return useMemo(
    () =>
      selected
        ? {
            webProps: CURRENT_ROW,
            accessibilityState: { ...accessibilityState, selected },
            mark: <SettingsSelectionMark />,
          }
        : { webProps: null, accessibilityState, mark: null },
    [accessibilityState, selected],
  );
}

const HIDDEN_FROM_ASSISTIVE_TECH = {
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants",
  "aria-hidden": true,
} as const;

/** The summary before the chevron, or the external link label in its place. */
function RowTrailing({
  external,
  hovered,
  summary,
  summaryLeading,
  titleStyle,
  beforeChevron,
}: {
  external: boolean;
  hovered: boolean;
  summary: string | undefined;
  summaryLeading: ReactNode;
  titleStyle: SettingsRowLayout["title"];
  /** A summary with nothing after it ends on the card's trailing rail. */
  beforeChevron: boolean;
}) {
  const summaryStyle = useMemo(
    () => [titleStyle, styles.summary, beforeChevron && styles.summaryBeforeChevron],
    [beforeChevron, titleStyle],
  );
  return (
    <View style={styles.summaryLine} {...HIDDEN_FROM_ASSISTIVE_TECH}>
      {/* Drawn the same as a section header's docs link, so the two read as one thing. */}
      {external ? <ExternalLinkLabel hovered={hovered}>{summary}</ExternalLinkLabel> : null}
      {!external && summaryLeading && summary ? (
        <View style={styles.summaryLeading}>{summaryLeading}</View>
      ) : null}
      {!external && summary ? (
        <Text style={summaryStyle} numberOfLines={1}>
          {summary}
        </Text>
      ) : null}
    </View>
  );
}

/** The line under the label. A hint with a status is always one line here; see `RowHintLine`. */
function RowHint({
  hint,
  status,
  style,
  oneLine,
}: {
  hint: string | undefined;
  status: SettingsRowHintStatus | undefined;
  style: SettingsRowLayout["hint"];
  oneLine: boolean;
}) {
  if (status) return <RowHintLine hint={hint} status={status} hintStyle={style} />;
  if (!hint) return null;
  return (
    <Text style={style} numberOfLines={oneLine ? 1 : undefined}>
      {hint}
    </Text>
  );
}

/**
 * The hint with its status mark. The line keeps the hint's own height in every status, so a row
 * does not move when its value arrives or its work starts. A long hint is cut to the line when the
 * row's detail says it in full; a row with no detail behind it `wraps` instead.
 */
export function RowHintLine({
  hint,
  status,
  hintStyle,
  flush = false,
  wraps = false,
}: {
  hint: string | undefined;
  /** Absent for a line with no mark. */
  status: SettingsRowHintStatus | undefined;
  hintStyle: SettingsRowLayout["hint"];
  /** Drops the space above the line, for a container that spaces its own lines. */
  flush?: boolean;
  /** Shows the whole hint on as many lines as it needs, with the mark on the first. */
  wraps?: boolean;
}) {
  const textStyle = useMemo(
    () => [hintStyle, styles.hintText, status === "error" && styles.hintError],
    [hintStyle, status],
  );
  const lineStyle = useMemo(() => [styles.hintLine, flush && styles.hintLineFlush], [flush]);
  if (status === "pending") {
    return (
      <View style={lineStyle}>
        {/* A blank line of hint text holds the height; the placeholder sits over it. */}
        <Text style={textStyle}> </Text>
        <HintPlaceholder />
      </View>
    );
  }
  return (
    <View style={lineStyle}>
      {status ? (
        <View style={styles.hintMark}>
          {status === "busy" ? (
            <ThemedLoadingSpinner size={14} uniProps={mutedIconColorMapping} />
          ) : (
            <View style={styles.errorDot} testID="settings-row-error-dot" />
          )}
        </View>
      ) : null}
      <Text style={textStyle} numberOfLines={wraps ? undefined : 1}>
        {hint}
      </Text>
    </View>
  );
}

function HintPlaceholder() {
  const pulse = useSkeletonPulse();
  return <SkeletonPulse pulse={pulse} style={styles.hintPlaceholder} />;
}

const styles = StyleSheet.create((theme) => ({
  // At least the add row's slot, so a smaller icon centers above its plus and labels share an edge.
  leading: {
    minWidth: ICON_SIZE.lg,
    flexShrink: 0,
    marginRight: theme.spacing[3],
    alignItems: "center",
    justifyContent: "center",
  },
  control: {
    flexShrink: 0,
    marginRight: theme.spacing[3],
  },
  // As wide as the row's leading padding and as tall as the row, so a finger finds it.
  grip: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: theme.spacing[4],
    alignItems: "center",
    justifyContent: "center",
  },
  gripHidden: {
    opacity: 0,
  },
  trailingAccessory: {
    marginRight: theme.spacing[2],
    flexShrink: 0,
  },
  pressTarget: {
    outlineOffset: -2,
  },
  // The label keeps its one-line width and the summary truncates in what is left. Any shrink,
  // even a fraction of a pixel, would wrap the label, so it does not shrink. The cap lets a long
  // label wrap before it pushes the chevron off the row. The auto right margin takes the rest of
  // the row, so the control, summary and chevron stay together at the end. Keep `flexGrow` off
  // both `labelContent` and `labelColumn`: under React Native's `YGErrataAll`
  // (`Errata::StretchFlexBasis`), a growing child inside an auto-basis `flexDirection: "row"`
  // container stretches the container's computed flex-basis to `maxWidth: "75%"` and crushes the
  // trailing summary into the remaining 25%.
  labelContent: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    maxWidth: "75%",
    paddingRight: theme.spacing[3],
    marginRight: "auto",
  },
  // Added to a settings row's content column, which holds the leading icon too.
  contentRow: {
    flex: 1,
    minWidth: 0,
    marginRight: theme.spacing[3],
    flexDirection: "row",
    alignItems: "center",
  },
  // Wraps inside the content's cap; the leading icon keeps its size.
  labelColumn: {
    flexShrink: 1,
    minWidth: 0,
  },
  trailingRow: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
  },
  // A hinted row's column grows from zero width, so an unbounded summary would squeeze it to
  // nothing and wrap the label one glyph per line. The trailing group (accessory, summary and
  // chevron) keeps at most half the row. The cap sits on the group because the group is the row's
  // child: a percentage inside the group resolves against the group, not the row.
  hintedTrailingRow: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "50%",
  },
  summaryLine: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
  },
  hintLine: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[1.5],
    marginTop: theme.spacing[1],
  },
  // About one line of hint text tall, so the mark centers on the first line when the hint wraps.
  // The negative margin takes that height out of the row: the text alone sizes the line, in any
  // font.
  hintMark: {
    height: Math.round(theme.fontSize.sm * 1.2),
    marginBottom: -Math.round(theme.fontSize.sm * 1.2),
    justifyContent: "center",
    flexShrink: 0,
  },
  hintLineFlush: {
    marginTop: 0,
  },
  // The line carries the hint's top margin, so the mark and the words share one baseline box.
  hintText: {
    marginTop: 0,
    flexShrink: 1,
    minWidth: 0,
  },
  hintError: {
    color: theme.colors.statusDanger,
  },
  errorDot: {
    width: 8,
    height: 8,
    flexShrink: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusDanger,
  },
  hintPlaceholder: {
    position: "absolute",
    left: 0,
    top: theme.spacing[0.5],
    bottom: theme.spacing[0.5],
    width: theme.spacing[32],
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  summaryLeading: {
    flexShrink: 0,
    marginRight: theme.spacing[1.5],
    alignItems: "center",
    justifyContent: "center",
  },
  summary: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
  },
  summaryBeforeChevron: {
    marginRight: theme.spacing[2],
  },
  hovered: {
    backgroundColor: theme.colors.surface2,
  },
  selected: {
    backgroundColor: theme.colors.surface2,
  },
  pressed: {
    backgroundColor: theme.colors.surface3,
  },
  // Optical: the chevron's ink sits about 4px inside its box whether it points right or down; this
  // puts the ink on the card's trailing rail, where the switch and the reports' refresh buttons end.
  chevron: { flexShrink: 0, marginRight: -theme.spacing[1] },
  chevronExpanded: {
    transform: [{ rotate: "90deg" }],
  },
}));
