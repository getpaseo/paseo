import { SidebarViewPicker } from "@/plugins/sidebar-view";
import { useCallback, useMemo, useState, type ComponentType, type ReactElement } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Blocks from "lucide-react-native/icons/blocks";
import GripVertical from "lucide-react-native/icons/grip-vertical";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { DraggableList, DraggableListHandle } from "@/components/draggable-list";
import type { DraggableRenderItemInfo } from "@/components/draggable-list.types";
import { Button } from "@/components/ui/button";
import { Shortcut } from "@/components/ui/shortcut";
import { Switch } from "@/components/ui/switch";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { useShortcutKeys } from "@/keyboard";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
  sidebarPlaces,
  useSidebarArrangement,
  useSidebarLayout,
  type SidebarNavItem,
  type SidebarPlace,
  type SidebarPlaceEntry,
} from "@/sidebar-nav";
import { pluginIconComponent } from "@/plugins/icons";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);
const ThemedGripVertical = withUnistyles(GripVertical);

const moveUpIcon = <ThemedArrowUp size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
const moveDownIcon = <ThemedArrowDown size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;

/** Plugin items register no icon, so they share this one; a legacy `addSidebarItem` keeps its own. */
const PLUGIN_ICON = Blocks;

type NavIconComponent = ComponentType<{ size: number; color: string }>;

function NavIcon({ Icon, color = "" }: { Icon: NavIconComponent; color?: string }) {
  return <Icon size={ICON_SIZE.md} color={color} />;
}

const ThemedNavIcon = withUnistyles(NavIcon);

function navItemIcon(item: SidebarNavItem): NavIconComponent {
  if (item.kind === "builtin") return builtinSidebarNavIcon(item.id);
  return item.group.kind === "legacy" ? pluginIconComponent(item.group.icon) : PLUGIN_ICON;
}

function navItemLabel(t: TFunction, item: SidebarNavItem): string {
  return item.kind === "builtin" ? t(builtinSidebarNavLabelKey(item.id)) : item.group.title;
}

interface SidebarNavRowProps {
  place: SidebarPlace;
  entry: SidebarPlaceEntry;
  onMove: (place: SidebarPlace, item: SidebarNavItem, direction: "up" | "down") => void;
  onSetVisible: (place: SidebarPlace, item: SidebarNavItem, visible: boolean) => void;
}

function SidebarNavRow({ place, entry, onMove, onSetVisible }: SidebarNavRowProps): ReactElement {
  const { t } = useTranslation();
  const { item, move } = entry;
  const label = navItemLabel(t, item);
  const chord = useShortcutKeys(
    item.kind === "builtin" ? builtinSidebarNavShortcutAction(item.id) : null,
  );
  const Icon = navItemIcon(item);

  const handleMoveUp = useCallback(() => onMove(place, item, "up"), [item, onMove, place]);
  const handleMoveDown = useCallback(() => onMove(place, item, "down"), [item, onMove, place]);
  const handleVisibleChange = useCallback(
    (visible: boolean) => onSetVisible(place, item, visible),
    [item, onSetVisible, place],
  );

  const leading = useMemo(() => <ThemedNavIcon Icon={Icon} uniProps={mutedColorMapping} />, [Icon]);
  const shortcutAccessory = useMemo(
    () => (chord ? <Shortcut chord={chord} /> : undefined),
    [chord],
  );

  return (
    <SettingsRow
      leading={leading}
      label={label}
      labelAccessory={shortcutAccessory}
      testID={`sidebar-nav-item-${item.key}`}
    >
      <View style={styles.rowActions}>
        {move ? (
          <>
            <Button
              variant="ghost"
              leftIcon={moveUpIcon}
              onPress={handleMoveUp}
              disabled={!move.up}
              accessibilityLabel={t("settings.appearance.sidebar.moveUp")}
              testID={`sidebar-nav-move-up-${item.key}`}
            />
            <Button
              variant="ghost"
              leftIcon={moveDownIcon}
              onPress={handleMoveDown}
              disabled={!move.down}
              accessibilityLabel={t("settings.appearance.sidebar.moveDown")}
              testID={`sidebar-nav-move-down-${item.key}`}
            />
          </>
        ) : null}
        <Switch
          value={item.visible}
          onValueChange={handleVisibleChange}
          accessibilityLabel={label}
          testID={`sidebar-nav-toggle-${item.key}`}
        />
      </View>
    </SettingsRow>
  );
}

/**
 * A reorderable row cell: the grip hangs absolutely in the row's leading padding over the full
 * row height (docs/drag-reorder.md), so the icon/label rail matches non-draggable rows. It shows
 * on hover, focus inside the row, or while dragging; always where there is no hover. Reveal lives
 * on this wrapper because SettingsRow has no hover/focus slot (mirrors UsageListCard).
 */
function SidebarDraggableRow({
  place,
  entry,
  index,
  isActive,
  onMove,
  onSetVisible,
}: {
  place: SidebarPlace;
  entry: SidebarPlaceEntry;
  index: number;
  isActive: boolean;
  onMove: SidebarNavRowProps["onMove"];
  onSetVisible: SidebarNavRowProps["onSetVisible"];
}): ReactElement {
  const { t } = useTranslation();
  const revealsWithoutHover = useRevealsWithoutHover();
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  // Focus events bubble from the row's controls, so tabbing into the row reveals the grip.
  const [hasFocus, setHasFocus] = useState(false);
  const handleFocus = useCallback(() => setHasFocus(true), []);
  const handleBlur = useCallback(() => setHasFocus(false), []);
  const gripVisible = isHovered || hasFocus || isActive || revealsWithoutHover;
  const label = navItemLabel(t, entry.item);
  return (
    <View
      style={index > 0 ? [styles.cell, settingsStyles.rowBorder] : styles.cell}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      <SidebarNavRow place={place} entry={entry} onMove={onMove} onSetVisible={onSetVisible} />
      <DraggableListHandle
        accessibilityLabel={t("settings.appearance.sidebar.reorderItem", { name: label })}
        testID={`sidebar-nav-drag-${entry.item.key}`}
        style={gripVisible ? styles.grip : [styles.grip, styles.gripHidden]}
      >
        <ThemedGripVertical size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
      </DraggableListHandle>
    </View>
  );
}

type OnReorder = (place: SidebarPlace, orderedKeys: readonly string[]) => void;

/** Contiguous runs of entries by holding: one DraggableList per run, so drags never cross holdings. */
function holdingSegments(place: SidebarPlace): SidebarPlaceEntry[][] {
  const segments: SidebarPlaceEntry[][] = [];
  for (const entry of place.entries) {
    const last = segments[segments.length - 1];
    if (last && last[0]?.holdingIndex === entry.holdingIndex) {
      last.push(entry);
    } else {
      segments.push([entry]);
    }
  }
  return segments;
}

function sidebarEntryKey(entry: SidebarPlaceEntry): string {
  return entry.item.key;
}

function SidebarHoldingList({
  place,
  entries,
  onMove,
  onSetVisible,
  onReorder,
}: {
  place: SidebarPlace;
  entries: SidebarPlaceEntry[];
  onMove: SidebarNavRowProps["onMove"];
  onSetVisible: SidebarNavRowProps["onSetVisible"];
  onReorder: OnReorder;
}): ReactElement {
  const handleDragEnd = useCallback(
    (next: SidebarPlaceEntry[]) =>
      onReorder(
        place,
        next.map((entry) => entry.item.key),
      ),
    [onReorder, place],
  );
  const renderItem = useCallback(
    ({ item: entry, index, isActive }: DraggableRenderItemInfo<SidebarPlaceEntry>) => (
      <SidebarDraggableRow
        place={place}
        entry={entry}
        index={index}
        isActive={isActive}
        onMove={onMove}
        onSetVisible={onSetVisible}
      />
    ),
    [onMove, onSetVisible, place],
  );
  return (
    <DraggableList
      data={entries}
      keyExtractor={sidebarEntryKey}
      renderItem={renderItem}
      onDragEnd={handleDragEnd}
      scrollEnabled={false}
      useDragHandle
      testID={`sidebar-nav-drag-list-${place.id}-${entries[0]?.holdingIndex ?? 0}`}
    />
  );
}

function SidebarPlaceCard({
  place,
  onMove,
  onSetVisible,
  onReorder,
}: Omit<SidebarNavRowProps, "entry"> & { onReorder: OnReorder }): ReactElement {
  const { t } = useTranslation();
  const segments = holdingSegments(place);
  const hasDraggable = place.entries.some((entry) => entry.move !== null);
  return (
    <SettingsSection
      title={t(place.title)}
      info={place.info ? t(place.info) : undefined}
      testID={`sidebar-nav-section-${place.id}`}
    >
      <SettingsCard>
        {/* SettingsCard borders its children, so each holding segment is one child and
            rows inside a segment carry their own border except the first. A place with
            nothing to reorder renders the plain rows exactly as before. */}
        {hasDraggable
          ? segments.map((segment) => {
              const first = segment[0];
              if (!first) return null;
              if (first.move !== null) {
                return (
                  <SidebarHoldingList
                    key={first.holdingIndex}
                    place={place}
                    entries={segment}
                    onMove={onMove}
                    onSetVisible={onSetVisible}
                    onReorder={onReorder}
                  />
                );
              }
              return (
                <View key={first.holdingIndex}>
                  {segment.map((entry, index) => (
                    <View
                      key={entry.item.key}
                      style={index > 0 ? settingsStyles.rowBorder : undefined}
                    >
                      <SidebarNavRow
                        place={place}
                        entry={entry}
                        onMove={onMove}
                        onSetVisible={onSetVisible}
                      />
                    </View>
                  ))}
                </View>
              );
            })
          : place.entries.map((entry) => (
              <SidebarNavRow
                key={entry.item.key}
                place={place}
                entry={entry}
                onMove={onMove}
                onSetVisible={onSetVisible}
              />
            ))}
      </SettingsCard>
    </SettingsSection>
  );
}

/**
 * Settings › Sidebar: one card per place of the layout on screen that holds something, listing
 * what the user can switch and order there.
 */
export function SidebarNavSection(): ReactElement {
  const { arrangement, setVisible, move, reorder } = useSidebarArrangement(useSidebarLayout());
  return (
    <>
      <SidebarViewPicker />
      {sidebarPlaces(arrangement).map((place) => (
        <SidebarPlaceCard
          key={place.id}
          place={place}
          onMove={move}
          onSetVisible={setVisible}
          onReorder={reorder}
        />
      ))}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  cell: {
    position: "relative",
  },
  // The grip hangs in the row's leading padding (row padding is spacing[4]), full height, so the
  // icon rail matches non-draggable rows and revealing it on hover moves nothing.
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
}));
