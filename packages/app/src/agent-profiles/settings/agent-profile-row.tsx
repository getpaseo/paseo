import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Text, View, type ViewProps } from "react-native";
import { useTranslation } from "react-i18next";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import ArrowUpToLine from "lucide-react-native/icons/arrow-up-to-line";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Copy from "lucide-react-native/icons/copy";
import GripVertical from "lucide-react-native/icons/grip-vertical";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import Pencil from "lucide-react-native/icons/pencil";
import Trash2 from "lucide-react-native/icons/trash";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { DraggableListHandle } from "@/components/draggable-list";
import { useSelectedRowRef } from "@/components/settings/item-row";
import { SettingsSelectionMark } from "@/components/settings/selection-mark";
import { focusCameFromKeyboard } from "@/components/ui/focus-origin";
import { isDrawnWithin } from "@/components/ui/pointer-target";
import { useOpenKebabMenuVisibility } from "@/components/ui/use-open-kebab-menu-visibility";
import {
  bySizing,
  ICON_BUTTON_SIZES,
  mapLayout,
  TOUCH_TARGET,
} from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import {
  extraMutedIconColorMapping,
  foregroundIconColorMapping,
  mutedIconColorMapping,
} from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressRow } from "@/components/ui/press-row";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useShowsRowControlsWithoutHover } from "@/hooks/hover-reveal";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { AgentProfileGlyph } from "../internal/agent-profile-glyph";
import { buildAgentProfileRosterSummary } from "../internal/profile-summary";

/** Shared column & rail geometry consumed by both RosterTableHeader and AgentProfileRow. */
export const ROSTER_COL_PROFILE_WIDTH = 184;
export const ROSTER_COL_RUNTIME_WIDTH = 248;
const ROSTER_TRAILING_SIZES = { touch: TOUCH_TARGET + 14, pointer: 42 } as const;
export const ROSTER_TRAILING_WIDTH = bySizing(ROSTER_TRAILING_SIZES);

const ROW_MIN_HEIGHT = bySizing({ touch: TOUCH_TARGET + 16, pointer: 56 });
const KEBAB_GLYPH_SIZE = ICON_SIZE.sm;
// The kebab's hitbox is larger than its glyph; it overhangs the row so the glyph sits on the
// card's trailing rail and the hitbox does not make the row taller.
const KEBAB_HITBOX_OVERHANG = bySizing({
  touch: (ICON_BUTTON_SIZES.small.touch - KEBAB_GLYPH_SIZE) / 2,
  pointer: (ICON_BUTTON_SIZES.small.pointer - KEBAB_GLYPH_SIZE) / 2,
});

const ThemedGripVertical = withUnistyles(GripVertical);
const ThemedMoreVertical = withUnistyles(MoreVertical);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedPencil = withUnistyles(Pencil);
const ThemedCopy = withUnistyles(Copy);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);
const ThemedArrowUpToLine = withUnistyles(ArrowUpToLine);
const ThemedTrash2 = withUnistyles(Trash2);

const destructiveIconColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const editMenuIcon = <ThemedPencil size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const duplicateMenuIcon = <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const moveUpMenuIcon = <ThemedArrowUp size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const moveDownMenuIcon = <ThemedArrowDown size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const moveTopMenuIcon = (
  <ThemedArrowUpToLine size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
);
const removeMenuIcon = <ThemedTrash2 size={ICON_SIZE.sm} uniProps={destructiveIconColorMapping} />;

const HIDDEN_FROM_ASSISTIVE_TECH = {
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants",
  "aria-hidden": true,
} as const;

/**
 * `table` is the three columns under the roster header, `column` the narrow 320px column beside an
 * open profile, and `stacked` everything under the name where three columns do not fit.
 */
export type AgentProfileRowLayout = "table" | "column" | "stacked";

// React Native Web does not derive this from `accessibilityState.selected` on a button.
const CURRENT_ROW = { "aria-current": "true" } as const;
const SELECTED = { selected: true } as const;
const SELECTION_MARK = <SettingsSelectionMark />;

export interface AgentProfileRowProps {
  serverId: string;
  profile: AgentProfile;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  isFirst: boolean;
  isLast: boolean;
  selected?: boolean;
  dragging?: boolean;
  layout?: AgentProfileRowLayout;
  /** Hides the drag handle when showing filtered search results while preserving the rail. */
  reorderable?: boolean;
  onEdit: (id: string) => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
  onMoveUp: (id: string) => void;
  onMoveDown: (id: string) => void;
  onMoveToTop: (id: string) => void;
}

function AgentProfileRowMenu({
  profileId,
  profileName,
  isFirst,
  isLast,
  reorderable,
  menuProps,
  onEdit,
  onDuplicate,
  onMoveUp,
  onMoveDown,
  onMoveToTop,
  onRemove,
}: {
  profileId: string;
  profileName: string;
  isFirst: boolean;
  isLast: boolean;
  reorderable: boolean;
  menuProps: { open: boolean; onOpenChange: (open: boolean) => void };
  onEdit: () => void;
  onDuplicate: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onMoveToTop: () => void;
  onRemove: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const showReorderItems = reorderable && (!isFirst || !isLast);
  return (
    <DropdownMenu {...menuProps} compactMode="sheet">
      <ToolbarButton
        kind="menu"
        label={t("settings.host.agentProfiles.profileActions", { name: profileName })}
        testID={`agent-profile-menu-${profileId}`}
      >
        <ThemedMoreVertical size={KEBAB_GLYPH_SIZE} uniProps={mutedIconColorMapping} />
      </ToolbarButton>
      <DropdownMenuContent side="bottom" align="end" width={180}>
        <DropdownMenuItem
          leading={editMenuIcon}
          onSelect={onEdit}
          testID={`agent-profile-edit-${profileId}`}
        >
          {t("settings.host.agentProfiles.editProfile")}
        </DropdownMenuItem>
        <DropdownMenuItem
          leading={duplicateMenuIcon}
          onSelect={onDuplicate}
          testID={`agent-profile-duplicate-${profileId}`}
        >
          {t("settings.host.agentProfiles.duplicate")}
        </DropdownMenuItem>
        {showReorderItems ? (
          <>
            <DropdownMenuSeparator />
            {!isFirst ? (
              <DropdownMenuItem
                leading={moveUpMenuIcon}
                onSelect={onMoveUp}
                testID={`agent-profile-move-up-${profileId}`}
              >
                {t("settings.host.agentProfiles.moveUp")}
              </DropdownMenuItem>
            ) : null}
            {!isLast ? (
              <DropdownMenuItem
                leading={moveDownMenuIcon}
                onSelect={onMoveDown}
                testID={`agent-profile-move-down-${profileId}`}
              >
                {t("settings.host.agentProfiles.moveDown")}
              </DropdownMenuItem>
            ) : null}
            {!isFirst ? (
              <DropdownMenuItem
                leading={moveTopMenuIcon}
                onSelect={onMoveToTop}
                testID={`agent-profile-move-top-${profileId}`}
              >
                {t("settings.host.agentProfiles.moveToTop")}
              </DropdownMenuItem>
            ) : null}
          </>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          destructive
          leading={removeMenuIcon}
          onSelect={onRemove}
          testID={`agent-profile-remove-${profileId}`}
        >
          {t("settings.host.agentProfiles.remove")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AgentProfileRowContent({
  serverId,
  profile,
  modelLabel,
  providerLabel,
  runtimeSubline,
  fullSummary,
  layout,
  highlighted,
}: {
  serverId: string;
  profile: AgentProfile;
  modelLabel: string | null;
  providerLabel: string;
  runtimeSubline: string;
  fullSummary: string;
  layout: AgentProfileRowLayout;
  highlighted: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const iconTile = (
    <View style={[styles.iconTile, highlighted && styles.iconTileHighlighted]}>
      <AgentProfileGlyph
        icon={profile.icon}
        color={profile.color}
        provider={profile.provider}
        serverId={serverId}
        size={ICON_SIZE.sm}
      />
    </View>
  );

  if (layout === "column") {
    return (
      <>
        {iconTile}
        <View style={styles.columnText}>
          <Text style={styles.nameText} numberOfLines={1}>
            {profile.name}
          </Text>
          <Text style={styles.stackedSpecText} numberOfLines={1}>
            {fullSummary}
          </Text>
        </View>
      </>
    );
  }

  if (layout === "stacked") {
    return (
      <>
        {iconTile}
        <View style={styles.stackedContent}>
          <Text style={styles.nameText} numberOfLines={1}>
            {profile.name}
          </Text>
          <Text style={styles.stackedSpecText} numberOfLines={1}>
            {fullSummary}
          </Text>
          {profile.notes ? (
            <Text
              style={styles.stackedNotesText}
              numberOfLines={2}
              testID={`agent-profile-notes-${profile.id}`}
            >
              {profile.notes}
            </Text>
          ) : null}
        </View>
      </>
    );
  }

  return (
    <>
      <View style={styles.colProfile}>
        {iconTile}
        <Text style={styles.nameText} numberOfLines={1}>
          {profile.name}
        </Text>
      </View>
      <View style={styles.colRuntime}>
        <View style={styles.modelLine}>
          <AgentProfileGlyph provider={profile.provider} serverId={serverId} size={ICON_SIZE.xs} />
          <Text style={styles.modelText} numberOfLines={1}>
            {modelLabel ?? providerLabel}
          </Text>
        </View>
        <Text style={styles.runtimeSubtext} numberOfLines={1}>
          {runtimeSubline}
        </Text>
      </View>
      <View style={styles.colNotes}>
        {profile.notes ? (
          <Text
            style={styles.notesText}
            numberOfLines={2}
            testID={`agent-profile-notes-${profile.id}`}
          >
            {profile.notes}
          </Text>
        ) : (
          <Text style={styles.notesEmptyText} numberOfLines={1}>
            {t("settings.host.agentProfiles.noRoutingNote")}
          </Text>
        )}
      </View>
    </>
  );
}

/**
 * Wide roster row (Profile | Model & runtime | When to use) that stacks on narrow panes.
 *
 * Follows docs/hover.md: hover lives on the row, the tap on the `PressRow` press target
 * under the content, and the kebab menu's open state is lifted via
 * `useOpenKebabMenuVisibility` so losing hover never unmounts an open menu.
 */
export function AgentProfileRow({
  serverId,
  profile,
  entries,
  isFirst,
  isLast,
  selected = false,
  dragging = false,
  layout: requestedLayout = "table",
  reorderable = true,
  onEdit,
  onDuplicate,
  onRemove,
  onMoveUp,
  onMoveDown,
  onMoveToTop,
}: AgentProfileRowProps): ReactElement {
  const { t } = useTranslation();
  const isCompactFormFactor = useIsCompactFormFactor();
  const rowRef = useSelectedRowRef(selected);
  const [isHovered, setIsHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);

  const alwaysShowAffordances = useShowsRowControlsWithoutHover();
  const { showKebab, menuProps } = useOpenKebabMenuVisibility(
    isHovered || keyboardFocused || dragging || alwaysShowAffordances,
  );
  const showRowAffordances = showKebab;

  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  // Leaving for the row's own open menu is not a leave to React; see `isDrawnWithin`.
  const handlePointerMove = useCallback<NonNullable<ViewProps["onPointerMove"]>>(
    (event) => setIsHovered(isDrawnWithin(event.currentTarget, event.target)),
    [],
  );
  const handleFocusWithin = useCallback<NonNullable<ViewProps["onFocus"]>>(
    (event) => setKeyboardFocused(focusCameFromKeyboard(event.target)),
    [],
  );
  const handleBlurWithin = useCallback(() => setKeyboardFocused(false), []);

  const handleEdit = useCallback(() => onEdit(profile.id), [onEdit, profile.id]);
  const handleDuplicate = useCallback(() => onDuplicate(profile.id), [onDuplicate, profile.id]);
  const handleRemove = useCallback(() => onRemove(profile.id), [onRemove, profile.id]);
  const handleMoveUp = useCallback(() => onMoveUp(profile.id), [onMoveUp, profile.id]);
  const handleMoveDown = useCallback(() => onMoveDown(profile.id), [onMoveDown, profile.id]);
  const handleMoveToTop = useCallback(() => onMoveToTop(profile.id), [onMoveToTop, profile.id]);

  const formatFeatureCount = useCallback(
    (count: number) =>
      count === 1
        ? t("settings.host.agentProfiles.featureCountOne", { count })
        : t("settings.host.agentProfiles.featureCount", { count }),
    [t],
  );

  const systemPromptLabel = t("settings.host.agentProfiles.systemPromptLabel");

  const rosterSummary = useMemo(
    () =>
      buildAgentProfileRosterSummary({
        profile,
        entries,
        formatFeatureCount,
        systemPromptLabel,
      }),
    [entries, formatFeatureCount, profile, systemPromptLabel],
  );
  const fullSummary = useMemo(
    () => rosterSummary.allTags.map((tag) => tag.label).join(" · "),
    [rosterSummary.allTags],
  );
  const runtimeSubline = useMemo(
    () => rosterSummary.runtimeDetails.join(" · "),
    [rosterSummary.runtimeDetails],
  );

  const layout: AgentProfileRowLayout = isCompactFormFactor ? "stacked" : requestedLayout;
  const isStacked = layout === "stacked";
  const isHighlighted = selected || isHovered || menuProps.open || dragging;

  const rowContainerStyle = useMemo(
    () => [
      styles.row,
      layout === "column" && styles.rowColumn,
      !isFirst && settingsStyles.rowBorder,
      isHighlighted && styles.rowHighlighted,
    ],
    [isFirst, isHighlighted, layout],
  );

  const gripStyle = useMemo(
    () => (showRowAffordances ? styles.grip : [styles.grip, styles.affordanceHidden]),
    [showRowAffordances],
  );
  const kebabStyle = useMemo(
    () => [kebabStyles[layout], !showRowAffordances && styles.affordanceHidden],
    [layout, showRowAffordances],
  );

  const chevronColor = isHovered || selected ? foregroundIconColorMapping : mutedIconColorMapping;
  const trailingChevron = useMemo(
    () =>
      isStacked ? null : (
        <View {...HIDDEN_FROM_ASSISTIVE_TECH}>
          <ThemedChevronRight size={ICON_SIZE.sm} uniProps={chevronColor} />
        </View>
      ),
    [isStacked, chevronColor],
  );

  return (
    <PressRow
      ref={rowRef}
      style={rowContainerStyle}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerMove={handlePointerMove}
      onFocusWithin={handleFocusWithin}
      onBlurWithin={handleBlurWithin}
      {...(selected ? CURRENT_ROW : null)}
      testID={`agent-profile-row-${profile.id}`}
      accessibilityRole="button"
      accessibilityState={selected ? SELECTED : undefined}
      accessibilityLabel={`${profile.name}, ${fullSummary}`}
      onPress={handleEdit}
      highlightStyle={styles.rowPressed}
      pressTestID={`agent-profile-row-press-${profile.id}`}
      contentStyle={contentStyles[layout]}
      decoration={selected ? SELECTION_MARK : undefined}
      actions={
        <>
          {/* A stacked row opens on tap like the wide one; the kebab alone ends it, on the
              trailing rail. */}
          <View style={kebabStyle} pointerEvents={showRowAffordances ? "auto" : "none"}>
            <AgentProfileRowMenu
              profileId={profile.id}
              profileName={profile.name}
              isFirst={isFirst}
              isLast={isLast}
              reorderable={reorderable}
              menuProps={menuProps}
              onEdit={handleEdit}
              onDuplicate={handleDuplicate}
              onMoveUp={handleMoveUp}
              onMoveDown={handleMoveDown}
              onMoveToTop={handleMoveToTop}
              onRemove={handleRemove}
            />
          </View>
          {reorderable ? (
            <DraggableListHandle
              accessibilityLabel={t("settings.host.agentProfiles.reorderProfile", {
                name: profile.name,
              })}
              style={gripStyle}
              testID={`agent-profile-drag-${profile.id}`}
            >
              <ThemedGripVertical size={ICON_SIZE.sm} uniProps={extraMutedIconColorMapping} />
            </DraggableListHandle>
          ) : null}
        </>
      }
      trailing={trailingChevron}
      trailingStyle={styles.chevron}
    >
      <AgentProfileRowContent
        serverId={serverId}
        profile={profile}
        modelLabel={rosterSummary.modelLabel}
        providerLabel={rosterSummary.providerLabel}
        runtimeSubline={runtimeSubline}
        fullSummary={fullSummary}
        layout={layout}
        highlighted={isHighlighted}
      />
    </PressRow>
  );
}

// The roster header's trailing column holds the kebab, a gap and the chevron's glyph. The kebab's
// width follows the same sizing as the column, so each breakpoint gets its own leading space.
function kebabLeadingSpace(columnWidth: number, kebabWidth: number, gap: number) {
  return columnWidth - kebabWidth - gap - (ICON_SIZE.sm - gap);
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: ROW_MIN_HEIGHT,
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[2],
  },
  rowHighlighted: {
    backgroundColor: theme.colors.surface2,
  },
  // Two single-line rows fit in the 56px height the three columns give a row, so rows keep a
  // uniform height in the 320px split column.
  rowColumn: {
    paddingVertical: theme.spacing[2],
  },
  rowPressed: {
    backgroundColor: theme.colors.surface3,
  },
  // The grip hangs in the row's leading padding, as on a Usage card, so the icon tile sits on the
  // card's rail with or without it and revealing it on hover moves nothing. It takes the padding's
  // full height so a finger finds it.
  grip: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: theme.spacing[4],
    alignItems: "center",
    justifyContent: "center",
  },
  affordanceHidden: {
    opacity: 0,
  },
  iconTile: {
    width: theme.spacing[7],
    height: theme.spacing[7],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  iconTileHighlighted: {
    backgroundColor: theme.colors.surface1,
  },
  columnMain: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  columnText: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  columns: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[4],
  },
  colProfile: {
    width: ROSTER_COL_PROFILE_WIDTH,
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  colRuntime: {
    width: ROSTER_COL_RUNTIME_WIDTH,
    flexShrink: 0,
    gap: theme.spacing[0.5],
    minWidth: 0,
  },
  colNotes: {
    flex: 1,
    minWidth: 0,
  },
  nameText: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  modelLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  modelText: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  runtimeSubtext: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  notesText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  notesEmptyText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  stackedMain: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[3],
  },
  stackedContent: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  stackedSpecText: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  stackedNotesText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[0.5],
  },
  // The kebab and chevron end the row in the roster header's trailing column, the kebab a
  // spacing[1] before the chevron.
  kebabSlot: {
    marginLeft: bySizing({
      touch: kebabLeadingSpace(
        ROSTER_TRAILING_SIZES.touch,
        ICON_BUTTON_SIZES.small.touch,
        theme.spacing[1],
      ),
      pointer: kebabLeadingSpace(
        ROSTER_TRAILING_SIZES.pointer,
        ICON_BUTTON_SIZES.small.pointer,
        theme.spacing[1],
      ),
    }),
    alignItems: "center",
    justifyContent: "center",
  },
  kebabColumn: {
    marginVertical: mapLayout(KEBAB_HITBOX_OVERHANG, (overhang) => -overhang),
    alignItems: "center",
    justifyContent: "center",
  },
  kebabStacked: {
    marginRight: mapLayout(KEBAB_HITBOX_OVERHANG, (overhang) => -overhang),
    marginVertical: mapLayout(KEBAB_HITBOX_OVERHANG, (overhang) => -overhang),
    alignItems: "center",
    justifyContent: "center",
  },
  // Optical: matches SettingsRowHeader so the chevron sits on the card's trailing rail. It sits a
  // spacing[1] after the kebab, closer than the row's gap.
  chevron: {
    marginLeft: theme.spacing[1] - theme.spacing[2],
    marginRight: -theme.spacing[1],
  },
}));

// The view that holds a row's content in each layout.
const contentStyles = {
  table: styles.columns,
  column: styles.columnMain,
  stacked: styles.stackedMain,
};

const kebabStyles = {
  table: styles.kebabSlot,
  column: styles.kebabColumn,
  stacked: styles.kebabStacked,
};
