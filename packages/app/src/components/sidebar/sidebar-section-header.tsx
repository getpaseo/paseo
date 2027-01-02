import {
  type SidebarItemKind,
  sidebarMetrics,
  SIDEBAR_CONTENT_END_INSET,
  SIDEBAR_TRAILING_CONTROL_GAP,
  SIDEBAR_SECTION_RULE,
  sectionHeaderHitSlop,
} from "@/components/sidebar/sidebar-metrics";
import { useCallback, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressRow } from "@/components/ui/press-row";
import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import {
  SidebarGroupChevron,
  sidebarGroupStyles,
  SidebarInlineChevron,
} from "@/components/sidebar/sidebar-group-header";
import { controlSizingForLayout } from "@/components/ui/control-geometry";
import { useIsCompactFormFactor } from "@/constants/layout";

import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { densityIconBox } from "@/styles/density";

/** The sidebar list pads its rows by this much; a header reaches back through it. */
const LIST_INSET = 8;
/** The header's title sits this far from the sidebar's edge: the rows' icon rail. */
const EDGE_INSET = 16;

/**
 * The header of a sidebar section: Pinned, Workspaces and Archived. A rule runs edge to edge on
 * top of it, the title and actions sit on the rows' outer rails, and the whole bar collapses or
 * expands its section. Hover brightens the title and icon, and shows the chevron.
 *
 * `ruled={false}` is for the first section, where the nav separator already draws the line.
 * Touch-sized there are no rules: the title sits low in the bar, and space set on the visible ink
 * sets the sections apart (see `sidebar-metrics`). `actions` sit on the right edge and take their own presses.
 *
 * `chevron` places the fold indicator: `afterTitle` follows the title (hover-revealed on pointer,
 * always shown on touch) so `actions` sit directly on the trailing glyph rail; `trailing` puts it
 * on the right edge, always shown, for a section with no actions there, such as Archived.
 *
 * `opens="up"` is for a section whose body sits above its bar, so the bar stays under the pointer
 * that opened it: open, the chevron points up at the rows. Render it after its body in reading
 * order and let the container reverse them; see `SidebarSectionBody`.
 *
 * `leading` is an element for the icon slot that draws its own state, such as a host's status icon.
 * `titleSize="base"` is for a section named after a thing, such as a host, whose name reads as large
 * as its rows. `current` keeps the title bright while the section holds the open page.
 */
export function SidebarSectionHeader({
  title,
  collapsed,
  onToggle,
  icon,
  leading,
  titleSize = "sm",
  current = false,
  ruled = true,
  showRule = true,
  actions,
  chevron = "afterTitle",
  opens = "down",
  peek = false,
  testID,
}: {
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  titleSize?: "sm" | "base";
  current?: boolean;
  ruled?: boolean;
  /** When false, a ruled header keeps its 1pt rule height as transparent space. */
  showRule?: boolean;
  actions?: ReactNode;
  chevron?: "afterTitle" | "trailing";
  opens?: "down" | "up";
  /** Folded, a row still shows under the bar, such as the open workspace. */
  peek?: boolean;
  testID: string;
} & SectionIconSlot) {
  const revealsWithoutHover = useRevealsWithoutHover();
  const surfaceStyles = useSidebarSurfaceStyles();
  const { hovered, highlighted, hoverHandlers } = useBarHover();
  const accessibilityState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  const tone = highlighted ? "foreground" : "foregroundMuted";

  const sizing = controlSizingForLayout(useIsCompactFormFactor());
  const hitSlop = useMemo(() => sectionHeaderHitSlop(sizing), [sizing]);
  const chevronAfterTitle = chevron === "afterTitle" && (hovered || revealsWithoutHover);
  const actionSlot = useMemo(
    () =>
      actions ? (
        <View style={[styles.actions, chevron === "trailing" && styles.actionsBesideChevron]}>
          {actions}
        </View>
      ) : null,
    [actions, chevron],
  );
  const trailingChevron = useMemo(
    () =>
      chevron === "trailing" ? (
        <SidebarGroupChevron
          collapsed={collapsed}
          opens={opens}
          color={tone}
          testID={`${testID}-chevron`}
        />
      ) : null,
    [chevron, collapsed, opens, tone, testID],
  );

  // Hover is the press target's own: an action's menu is a portal that React counts as inside the
  // header, so a hover tracked on the row stays lit when that menu closes away from the pointer.
  return (
    <PressRow
      // A bar under its body is a dock's, which its own edge sets apart.
      style={[
        barStyle(ruled, showRule),
        opens === "down" && collapsed && !peek && styles.foldedTail,
      ]}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={accessibilityState}
      aria-expanded={!collapsed}
      onPress={onToggle}
      hitSlop={hitSlop}
      {...hoverHandlers}
      highlightStyle={surfaceStyles.selected}
      pressTestID={testID}
      contentStyle={styles.content}
      actions={actionSlot}
      trailing={trailingChevron}
    >
      <SectionTitle
        title={title}
        {...(icon ? { icon } : { leading })}
        size={titleSize}
        tone={tone}
        lit={highlighted || current}
        testID={`${testID}-title`}
      />
      {chevronAfterTitle ? (
        <SidebarInlineChevron collapsed={collapsed} opens={opens} testID={`${testID}-chevron`} />
      ) : null}
    </PressRow>
  );
}

function barStyle(ruled: boolean, showRule: boolean) {
  if (!ruled) return styles.header;
  return showRule ? styles.ruledHeader : styles.ruledHeaderQuiet;
}

/** The icon and name in a bar. The press target carries the title, so a screen reader reads it once. */
function SectionTitle({
  title,
  icon,
  leading,
  size,
  tone,
  lit,
  testID,
}: {
  title: string;
  size: "sm" | "base";
  tone: "foreground" | "foregroundMuted";
  lit: boolean;
  testID: string;
} & SectionIconSlot) {
  return (
    <>
      {icon || leading ? (
        <View style={styles.iconSlot} aria-hidden>
          {icon ? <DensityIcon icon={icon} size="sm" color={tone} /> : leading}
        </View>
      ) : null}
      <Text
        style={[lit ? styles.titleLit : styles.title, size === "base" && styles.titleBase]}
        numberOfLines={1}
        aria-hidden
        testID={testID}
      >
        {title}
      </Text>
    </>
  );
}

type SectionIcon = ComponentType<{ size: number; color: string; strokeWidth?: number }>;

/** One slot: an icon the bar colors, or an element that draws its own state. */
type SectionIconSlot =
  | { icon?: SectionIcon; leading?: undefined }
  | { icon?: undefined; leading?: ReactNode };

/** Tracks the pointer over a bar. Where nothing hovers, the bar never highlights. */
function useBarHover() {
  const revealsWithoutHover = useRevealsWithoutHover();
  const [hovered, setHovered] = useState(false);
  const onHoverIn = useCallback(() => setHovered(true), []);
  const onHoverOut = useCallback(() => setHovered(false), []);
  const hoverHandlers = useMemo(() => ({ onHoverIn, onHoverOut }), [onHoverIn, onHoverOut]);
  return { hovered, highlighted: hovered && !revealsWithoutHover, hoverHandlers };
}

/** A ruled bar that does something instead of folding a section, such as adding one more. */
export function SidebarSectionAction({
  title,
  icon,
  trailingIcon,
  onPress,
  testID,
}: {
  title: string;
  icon: SectionIcon;
  trailingIcon?: SectionIcon;
  onPress: () => void;
  testID: string;
}) {
  const surfaceStyles = useSidebarSurfaceStyles();
  const { highlighted, hoverHandlers } = useBarHover();
  const tone = highlighted ? "foreground" : "foregroundMuted";
  const trailing = useMemo(
    () =>
      trailingIcon ? (
        <View style={sidebarGroupStyles.chevron} aria-hidden>
          <DensityIcon icon={trailingIcon} size="sm" color={tone} />
        </View>
      ) : null,
    [tone, trailingIcon],
  );
  return (
    <PressRow
      style={styles.ruledHeader}
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      {...hoverHandlers}
      highlightStyle={surfaceStyles.selected}
      pressTestID={testID}
      contentStyle={styles.content}
      trailing={trailing}
    >
      <View style={styles.iconSlot} aria-hidden>
        <DensityIcon icon={icon} size="md" color={tone} />
      </View>
      <Text
        style={[highlighted ? styles.titleLit : styles.title, styles.titleBase]}
        numberOfLines={1}
        aria-hidden
      >
        {title}
      </Text>
    </PressRow>
  );
}

/** Names a section that never folds and leads the list, where the strip above draws the line. */
export function SidebarSectionLabel({ title }: { title: string }) {
  return (
    <View style={styles.header}>
      <Text style={[styles.title, styles.titleBase, styles.titleQuiet]} numberOfLines={1}>
        {title}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  const header = {
    height: metrics.sectionHeight,
    marginHorizontal: -LIST_INSET,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingTop: metrics.sectionTop,
    paddingBottom: metrics.sectionBottom,
    paddingLeft: EDGE_INSET,
    // Ends where the rows' content ends, so the actions and chevron share their trailing rail.
    paddingRight: LIST_INSET + SIDEBAR_CONTENT_END_INSET,
    userSelect: "none",
  } as const;
  const title = {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    lineHeight: metrics.textLine,
  } as const;
  return {
    header,
    ruledHeader: {
      ...header,
      height: metrics.ruledHeight,
      borderTopWidth: SIDEBAR_SECTION_RULE,
      borderTopColor: theme.colors.border,
    },
    ruledHeaderQuiet: {
      ...header,
      height: metrics.ruledHeight,
      borderTopWidth: SIDEBAR_SECTION_RULE,
      borderTopColor: "transparent",
    },
    foldedTail: {
      marginBottom: metrics.foldedTail,
    },
    rule: {
      borderTopWidth: SIDEBAR_SECTION_RULE,
      borderTopColor: theme.colors.border,
    },
    // The rows' leading slot, so an icon lands on their icon rail and the title on their title rail.
    iconSlot: {
      width: densityIconBox("md"),
      alignItems: "center",
      justifyContent: "center",
    },
    // Takes the free space, so the actions and a trailing chevron end the bar.
    content: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
    },
    title: {
      ...title,
      flexShrink: 1,
      color: theme.colors.foregroundMuted,
    },
    titleLit: {
      ...title,
      flexShrink: 1,
      color: theme.colors.foreground,
    },
    // The rows' own label size, on a workspace row's title line. The bar keeps its height.
    titleBase: {
      fontSize: theme.fontSize.base,
      lineHeight: metrics.titleLine,
    },
    titleQuiet: {
      color: theme.colors.foregroundExtraMuted,
    },
    actions: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[0.5],
    },
    // Against the chevron as a project header's kebab is against its chevron, so an action in a
    // trailing control's box lands on that kebab's column.
    actionsBesideChevron: {
      marginRight: SIDEBAR_TRAILING_CONTROL_GAP - theme.spacing[2],
    },
  };
});

/**
 * A section's rule on a line of its own, for a line that stands in for the next bar's rule. It
 * follows the bars' rules, so touch-sized it draws nothing. Render it where the bars render, at
 * the list's full width.
 */
export function SidebarSectionRule({ testID }: { testID?: string }) {
  return <View style={styles.rule} testID={testID} />;
}

/**
 * What sits under a section header. It starts and ends by its first and last items' kinds, so
 * the visible space from the bar to the first item, and from the last item to the next rule, is
 * the same whatever those items are. A collapsed bar with nothing under it renders no body.
 *
 * `opens="up"` puts the body above its bar: the rule is above the first item and the bar below the
 * last, so the two spaces trade ends and the section keeps its height.
 */
export function SidebarSectionBody({
  first,
  last,
  opens = "down",
  children,
}: {
  first: SidebarItemKind;
  /** Omit when the items end themselves, as the Workspaces groups do. */
  last?: SidebarItemKind;
  opens?: "down" | "up";
  children: ReactNode;
}) {
  const style =
    opens === "up"
      ? [bodyStyles[`tail-${first}-above`], last && bodyStyles[`lead-${last}-above`]]
      : [bodyStyles[`lead-${first}`], last && bodyStyles[`tail-${last}`]];
  return <View style={style}>{children}</View>;
}

const bodyStyles = StyleSheet.create((theme) => {
  const { lead, tail } = sidebarMetrics(theme.fontSize.base);
  return {
    "lead-row": { paddingTop: lead("row") },
    "lead-headerRow": { paddingTop: lead("headerRow") },
    "lead-groupHeader": { paddingTop: lead("groupHeader") },
    "lead-link": { paddingTop: lead("link") },
    "tail-row": { paddingBottom: tail("row") },
    "tail-headerRow": { paddingBottom: tail("headerRow") },
    "tail-groupHeader": { paddingBottom: tail("groupHeader") },
    "tail-link": { paddingBottom: tail("link") },
    "tail-row-above": { paddingTop: tail("row") },
    "tail-headerRow-above": { paddingTop: tail("headerRow") },
    "tail-groupHeader-above": { paddingTop: tail("groupHeader") },
    "tail-link-above": { paddingTop: tail("link") },
    "lead-row-above": { paddingBottom: lead("row") },
    "lead-headerRow-above": { paddingBottom: lead("headerRow") },
    "lead-groupHeader-above": { paddingBottom: lead("groupHeader") },
    "lead-link-above": { paddingBottom: lead("link") },
  };
});
