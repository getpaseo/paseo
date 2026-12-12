import { SidebarViewPicker } from "@/plugins/sidebar-view";
import { useCallback, useMemo, type ComponentType, type ReactElement } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Blocks from "lucide-react-native/icons/blocks";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Shortcut } from "@/components/ui/shortcut";
import { Switch } from "@/components/ui/switch";
import { useShortcutKeys } from "@/keyboard";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@/components/settings";
import { useAppSettings } from "@/hooks/use-settings";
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
import { ICON_SIZE, type Theme } from "@/styles/theme";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);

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

function SidebarPlaceCard({
  place,
  onMove,
  onSetVisible,
}: Omit<SidebarNavRowProps, "entry">): ReactElement {
  const { t } = useTranslation();
  return (
    <SettingsSection
      title={t(place.title)}
      info={place.info ? t(place.info) : undefined}
      testID={`sidebar-nav-section-${place.id}`}
    >
      <SettingsCard>
        {place.entries.map((entry) => (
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
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const changeArchiveFocus = useCallback(
    (openAdjacentWorkspaceOnArchive: boolean) =>
      void updateSettings({ openAdjacentWorkspaceOnArchive }),
    [updateSettings],
  );
  const { arrangement, setVisible, move } = useSidebarArrangement(useSidebarLayout());
  return (
    <>
      <SidebarViewPicker />
      <SettingsSection title={t("settings.appearance.sidebar.archive.title")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.appearance.sidebar.archive.label")}
            hint={t("settings.appearance.sidebar.archive.description")}
            value={settings.openAdjacentWorkspaceOnArchive}
            onValueChange={changeArchiveFocus}
          />
        </SettingsCard>
      </SettingsSection>
      {sidebarPlaces(arrangement).map((place) => (
        <SidebarPlaceCard key={place.id} place={place} onMove={move} onSetVisible={setVisible} />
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
}));
