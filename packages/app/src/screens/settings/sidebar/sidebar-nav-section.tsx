import { SidebarViewPicker } from "@/plugins/sidebar-view";
import { useCallback, useMemo, type ComponentType, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { LucideIcon } from "lucide-react-native";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Blocks from "lucide-react-native/icons/blocks";
import CalendarClock from "lucide-react-native/icons/calendar-clock";
import Gauge from "lucide-react-native/icons/gauge";
import Plus from "lucide-react-native/icons/plus";
import Search from "lucide-react-native/icons/search";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Shortcut } from "@/components/ui/shortcut";
import { Switch } from "@/components/ui/switch";
import { useShortcutKeys } from "@/keyboard";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import {
  sidebarPlaces,
  type SidebarPlace,
  type SidebarPlaceEntry,
} from "@/sidebar-nav/arrangement";
import {
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
  type BuiltinSidebarItemId,
  type SidebarNavItem,
} from "@/sidebar-nav/model";
import { pluginIconComponent } from "@/plugins/icons";
import { useSidebarArrangement, useSidebarLayout } from "@/sidebar-nav/use-sidebar-nav-items";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);

const moveUpIcon = <ThemedArrowUp size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
const moveDownIcon = <ThemedArrowDown size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;

const BUILTIN_ICONS: Record<BuiltinSidebarItemId, LucideIcon> = {
  "new-workspace": Plus,
  search: Search,
  schedules: CalendarClock,
  usage: Gauge,
};

/** Plugin items register no icon, so they share this one; a legacy `addSidebarItem` keeps its own. */
const PLUGIN_ICON = Blocks;

type NavIconComponent = ComponentType<{ size: number; color: string }>;

function NavIcon({ Icon, color = "" }: { Icon: NavIconComponent; color?: string }) {
  return <Icon size={ICON_SIZE.md} color={color} />;
}

const ThemedNavIcon = withUnistyles(NavIcon);

function navItemIcon(item: SidebarNavItem): NavIconComponent {
  if (item.kind === "builtin") return BUILTIN_ICONS[item.id];
  return item.group.kind === "legacy" ? pluginIconComponent(item.group.icon) : PLUGIN_ICON;
}

function navItemLabel(t: TFunction, item: SidebarNavItem): string {
  return item.kind === "builtin" ? t(builtinSidebarNavLabelKey(item.id)) : item.group.title;
}

/** Own component so the row can stay hook-free about which items have a shortcut. */
function NavItemShortcut({ item }: { item: SidebarNavItem }): ReactElement | null {
  const chord = useShortcutKeys(
    item.kind === "builtin" ? builtinSidebarNavShortcutAction(item.id) : null,
  );
  return chord ? <Shortcut chord={chord} /> : null;
}

interface SidebarNavRowProps {
  place: SidebarPlace;
  entry: SidebarPlaceEntry;
  isFirst: boolean;
  onMove: (place: SidebarPlace, entry: SidebarPlaceEntry, direction: "up" | "down") => void;
  onSetVisible: (entry: SidebarPlaceEntry, visible: boolean) => void;
}

function SidebarNavRow({
  place,
  entry,
  isFirst,
  onMove,
  onSetVisible,
}: SidebarNavRowProps): ReactElement {
  const { t } = useTranslation();
  const { item, move } = entry;
  const label = navItemLabel(t, item);

  const handleMoveUp = useCallback(() => onMove(place, entry, "up"), [entry, onMove, place]);
  const handleMoveDown = useCallback(() => onMove(place, entry, "down"), [entry, onMove, place]);
  const handleVisibleChange = useCallback(
    (visible: boolean) => onSetVisible(entry, visible),
    [entry, onSetVisible],
  );

  const rowStyle = useMemo(
    () => [settingsStyles.row, isFirst ? null : settingsStyles.rowBorder, styles.row],
    [isFirst],
  );

  return (
    <View style={rowStyle} testID={`sidebar-nav-item-${item.key}`}>
      <View style={styles.rowMain}>
        <ThemedNavIcon Icon={navItemIcon(item)} uniProps={mutedColorMapping} />
        <Text style={settingsStyles.rowTitle} numberOfLines={1}>
          {label}
        </Text>
        <NavItemShortcut item={item} />
      </View>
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
    </View>
  );
}

function SidebarPlaceCard({
  place,
  onMove,
  onSetVisible,
}: Omit<SidebarNavRowProps, "entry" | "isFirst">): ReactElement | null {
  const { t } = useTranslation();
  const entries = place.entries.filter((entry) => entry.configurable);
  if (entries.length === 0) return null;

  return (
    <SettingsSection
      title={t(place.title)}
      info={place.info ? t(place.info) : undefined}
      testID={`sidebar-nav-section-${place.id}`}
    >
      <View style={settingsStyles.card}>
        {entries.map((entry, index) => (
          <SidebarNavRow
            key={entry.item.key}
            place={place}
            entry={entry}
            isFirst={index === 0}
            onMove={onMove}
            onSetVisible={onSetVisible}
          />
        ))}
      </View>
    </SettingsSection>
  );
}

/**
 * Settings › Sidebar: one card per place of the layout on screen, listing what the user can switch
 * and order there. A place with nothing to choose has no card.
 */
export function SidebarNavSection(): ReactElement {
  const { arrangement, setVisible, move } = useSidebarArrangement(useSidebarLayout());
  return (
    <>
      <SidebarViewPicker />
      {sidebarPlaces(arrangement).map((place) => (
        <SidebarPlaceCard key={place.id} place={place} onMove={move} onSetVisible={setVisible} />
      ))}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    gap: theme.spacing[2],
  },
  rowMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));
