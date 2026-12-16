import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import ArrowUpToLine from "lucide-react-native/icons/arrow-up-to-line";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Copy from "lucide-react-native/icons/copy";
import GripVertical from "lucide-react-native/icons/grip-vertical";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import Lock from "lucide-react-native/icons/lock";
import Pencil from "lucide-react-native/icons/pencil";
import Trash2 from "lucide-react-native/icons/trash";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { DraggableListHandle } from "@/components/draggable-list";
import { useOpenKebabMenuVisibility } from "@/components/sidebar/use-open-kebab-menu-visibility";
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
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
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
const ThemedLock = withUnistyles(Lock);
const ThemedCopy = withUnistyles(Copy);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);
const ThemedArrowUpToLine = withUnistyles(ArrowUpToLine);
const ThemedTrash2 = withUnistyles(Trash2);

const destructiveIconColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const editMenuIcon = <ThemedPencil size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const viewSpecMenuIcon = <ThemedLock size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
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

export interface AgentProfileRowProps {
  serverId: string;
  profile: AgentProfile;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  isFirst: boolean;
  isLast: boolean;
  selected?: boolean;
  dragging?: boolean;
  /** Stacked layout when narrow or on compact form factors. */
  compactLayout?: boolean;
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
  isLocked,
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
  /** A locked Bot opens its read-only spec instead of the editor. */
  isLocked: boolean;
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
          leading={isLocked ? viewSpecMenuIcon : editMenuIcon}
          onSelect={onEdit}
          testID={`agent-profile-edit-${profileId}`}
        >
          {isLocked
            ? t("settings.host.agentProfiles.viewSpec")
            : t("settings.host.agentProfiles.editProfile")}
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
        {isLocked ? null : (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              destructive
              leading={removeMenuIcon}
              onSelect={onRemove}
              testID={`agent-profile-remove-${profileId}`}
            >
              {t("settings.host.agentProfiles.remove")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProfileBadge({ profile }: { profile: AgentProfile }): ReactElement | null {
  const { t } = useTranslation();
  const locked = profile.locked === true;
  if (!locked && !profile.isBuiltin) {
    return null;
  }
  return (
    <View
      style={locked ? styles.lockedBadge : styles.builtinBadge}
      testID={locked ? `agent-profile-locked-badge-${profile.id}` : undefined}
    >
      <Text style={styles.builtinBadgeText}>
        {locked
          ? t("settings.host.agentProfiles.lockedBadge")
          : t("settings.host.agentProfiles.builtinBadge")}
      </Text>
    </View>
  );
}

function AgentProfileRowContent({
  serverId,
  profile,
  modelLabel,
  providerLabel,
  runtimeSubline,
  fullSummary,
  isStacked,
}: {
  serverId: string;
  profile: AgentProfile;
  modelLabel: string | null;
  providerLabel: string;
  runtimeSubline: string;
  fullSummary: string;
  isStacked: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const badge = <ProfileBadge profile={profile} />;
  const iconTile = (
    <View style={styles.iconTile}>
      <AgentProfileGlyph
        icon={profile.icon}
        color={profile.color}
        provider={profile.provider}
        serverId={serverId}
        size={ICON_SIZE.sm}
      />
    </View>
  );

  if (isStacked) {
    return (
      <>
        {iconTile}
        <View style={styles.stackedContent}>
          <View style={styles.nameLine}>
            <Text style={styles.nameText} numberOfLines={1}>
              {profile.name}
            </Text>
            {badge}
          </View>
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
        <View style={styles.profileText}>
          <Text style={styles.nameText} numberOfLines={1}>
            {profile.name}
          </Text>
          {badge}
        </View>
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
  compactLayout = false,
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
  const { finePointer, touchScreen } = usePointerCapabilities();
  const [isHovered, setIsHovered] = useState(false);

  const alwaysShowAffordances = !finePointer || touchScreen || isCompactFormFactor;
  const { showKebab, menuProps } = useOpenKebabMenuVisibility(
    isHovered || dragging || alwaysShowAffordances,
  );
  const showRowAffordances = showKebab;

  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);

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

  const isStacked = compactLayout || isCompactFormFactor;

  const rowContainerStyle = useMemo(
    () => [
      styles.row,
      !isFirst && settingsStyles.rowBorder,
      selected && styles.rowSelected,
      (isHovered || menuProps.open) && !selected && styles.rowHovered,
      dragging && styles.rowDragging,
    ],
    [dragging, isFirst, isHovered, menuProps.open, selected],
  );

  const gripStyle = useMemo(
    () => (showRowAffordances ? styles.grip : [styles.grip, styles.affordanceHidden]),
    [showRowAffordances],
  );
  const kebabVisibilityStyle = useMemo(
    () => [styles.kebabSlot, !showRowAffordances && styles.affordanceHidden],
    [showRowAffordances],
  );
  const stackedKebabStyle = useMemo(
    () => [styles.kebabStacked, !showRowAffordances && styles.affordanceHidden],
    [showRowAffordances],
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
      style={rowContainerStyle}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      testID={`agent-profile-row-${profile.id}`}
      accessibilityRole="button"
      accessibilityLabel={`${profile.name}, ${fullSummary}`}
      onPress={handleEdit}
      highlightStyle={styles.rowPressed}
      pressTestID={`agent-profile-row-press-${profile.id}`}
      contentStyle={isStacked ? styles.stackedMain : styles.columns}
      actions={
        <>
          {/* A stacked row opens on tap like the wide one; the kebab alone ends it, on the
              trailing rail. */}
          <View
            style={isStacked ? stackedKebabStyle : kebabVisibilityStyle}
            pointerEvents={showRowAffordances ? "auto" : "none"}
          >
            <AgentProfileRowMenu
              profileId={profile.id}
              profileName={profile.name}
              isLocked={profile.locked === true}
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
      {selected ? <View style={styles.selectedIndicator} /> : null}
      <AgentProfileRowContent
        serverId={serverId}
        profile={profile}
        modelLabel={rosterSummary.modelLabel}
        providerLabel={rosterSummary.providerLabel}
        runtimeSubline={runtimeSubline}
        fullSummary={fullSummary}
        isStacked={isStacked}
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
  rowHovered: {
    backgroundColor: theme.colors.surface2,
  },
  rowSelected: {
    backgroundColor: theme.colors.surface3,
  },
  // In the content, which spans the row inside its padding: the bar reaches back to the row's
  // edge and ends a little inside its top and bottom.
  selectedIndicator: {
    position: "absolute",
    left: -theme.spacing[4],
    top: theme.spacing[2] - theme.spacing[3],
    bottom: theme.spacing[2] - theme.spacing[3],
    width: theme.borderWidth[2],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  rowPressed: {
    backgroundColor: theme.colors.surface3,
  },
  rowDragging: {
    backgroundColor: theme.colors.surface2,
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
  profileText: {
    flexShrink: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  nameLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  builtinBadge: {
    alignSelf: "flex-start",
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface3,
  },
  lockedBadge: {
    alignSelf: "flex-start",
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  builtinBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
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
