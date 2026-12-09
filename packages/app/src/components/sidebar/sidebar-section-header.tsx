import { useCallback, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressRow } from "@/components/ui/press-row";
import { SidebarGroupChevron, sidebarGroupStyles } from "@/components/sidebar/sidebar-group-header";
import {
  SIDEBAR_CONTENT_END_INSET,
  SIDEBAR_RULED_SECTION_HEADER_HEIGHT,
  SIDEBAR_SECTION_HEADER_HEIGHT,
  sectionBodyLead,
  sectionBodyTail,
  type SidebarItemKind,
} from "@/components/sidebar/sidebar-metrics";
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
 * `actions` sit on the right edge and take their own presses. The chevron follows the title and
 * shows while the pointer is over the bar; touch has no hover, so there it always shows.
 * `chevron="trailing"` puts it on the right edge instead, on the group chevrons' rail, always
 * shown: for a section with no actions there, such as Archived.
 *
 * `endReserve` keeps the bar's end clear of a control drawn over it, such as the phone sidebar's
 * close button when this bar is the list's first line: the actions move in by that much.
 *
 * `opens="up"` is for a section whose body sits above its bar, so the bar stays under the pointer
 * that opened it: open, the chevron points up at the rows. Render it after its body in reading
 * order and let the container reverse them; see `SidebarSectionBody`.
 */
export function SidebarSectionHeader({
  title,
  collapsed,
  onToggle,
  icon,
  ruled = true,
  actions,
  chevron = "afterTitle",
  opens = "down",
  endReserve = 0,
  testID,
}: {
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  icon?: ComponentType<{ size: number; color: string; strokeWidth?: number }>;
  ruled?: boolean;
  actions?: ReactNode;
  chevron?: "afterTitle" | "trailing";
  opens?: "down" | "up";
  endReserve?: number;
  testID: string;
}) {
  const revealsWithoutHover = useRevealsWithoutHover();
  const [hovered, setHovered] = useState(false);
  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);
  const accessibilityState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  const lit = hovered && !revealsWithoutHover;
  const tone = lit ? "foreground" : "foregroundMuted";

  const chevronAfterTitle = chevron === "afterTitle" && (hovered || revealsWithoutHover);
  const actionSlot = useMemo(
    () => (actions ? <View style={styles.actions}>{actions}</View> : null),
    [actions],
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
      style={[ruled ? styles.ruledHeader : styles.header, styles.end(endReserve)]}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={accessibilityState}
      aria-expanded={!collapsed}
      onPress={onToggle}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      highlightStyle={sidebarGroupStyles.headerPressed}
      pressTestID={testID}
      contentStyle={styles.content}
      actions={actionSlot}
      trailing={trailingChevron}
    >
      {icon ? (
        <View style={styles.iconSlot} aria-hidden>
          <DensityIcon icon={icon} size="sm" color={tone} />
        </View>
      ) : null}
      {/* The press target carries the title and state; a screen reader reads the header once. */}
      <Text
        style={lit ? styles.titleLit : styles.title}
        numberOfLines={1}
        aria-hidden
        testID={`${testID}-title`}
      >
        {title}
      </Text>
      {chevronAfterTitle ? (
        <View aria-hidden testID={`${testID}-chevron`}>
          {/* Passive chrome behind the muted title: the bar's fold state, never its subject. */}
          <DensityIcon
            icon={collapsed ? ChevronRight : ChevronDown}
            size="xs"
            color="foregroundExtraMuted"
          />
        </View>
      ) : null}
    </PressRow>
  );
}

const styles = StyleSheet.create((theme) => {
  const header = {
    height: SIDEBAR_SECTION_HEADER_HEIGHT,
    marginHorizontal: -LIST_INSET,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: EDGE_INSET,
    userSelect: "none",
  } as const;
  const title = {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    lineHeight: 16,
  } as const;
  return {
    header,
    ruledHeader: {
      ...header,
      height: SIDEBAR_RULED_SECTION_HEADER_HEIGHT,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    // Ends where the rows' content ends, so the actions share their trailing rail.
    end: (reserve: number) => ({
      paddingRight: LIST_INSET + SIDEBAR_CONTENT_END_INSET + reserve,
    }),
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
    actions: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[0.5],
    },
  };
});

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

const bodyStyles = StyleSheet.create({
  "lead-row": { paddingTop: sectionBodyLead("row") },
  "lead-groupHeader": { paddingTop: sectionBodyLead("groupHeader") },
  "lead-link": { paddingTop: sectionBodyLead("link") },
  "tail-row": { paddingBottom: sectionBodyTail("row") },
  "tail-groupHeader": { paddingBottom: sectionBodyTail("groupHeader") },
  "tail-link": { paddingBottom: sectionBodyTail("link") },
  "tail-row-above": { paddingTop: sectionBodyTail("row") },
  "tail-groupHeader-above": { paddingTop: sectionBodyTail("groupHeader") },
  "tail-link-above": { paddingTop: sectionBodyTail("link") },
  "lead-row-above": { paddingBottom: sectionBodyLead("row") },
  "lead-groupHeader-above": { paddingBottom: sectionBodyLead("groupHeader") },
  "lead-link-above": { paddingBottom: sectionBodyLead("link") },
});
