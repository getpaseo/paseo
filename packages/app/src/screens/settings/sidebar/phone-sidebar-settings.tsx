import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import CirclePlus from "lucide-react-native/icons/circle-plus";
import CircleMinus from "lucide-react-native/icons/circle-minus";
import Monitor from "lucide-react-native/icons/monitor";
import { SettingsCard, SettingsRow, SettingsSection, SettingsRowMenu } from "@/components/settings";
import { Icon } from "@/components/ui/icon";
import { DensityIcon } from "@/components/ui/density-icon";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { menuSymbol } from "@/components/ui/menu-symbol";
import { Switch } from "@/components/ui/switch";
import { usePhoneShortcuts } from "@/sidebar-nav/use-phone-shortcuts";
import {
  canHideShortcut,
  type PhoneShortcut,
  type ShortcutDestination,
  type ShortcutCommand,
} from "@/sidebar-nav/phone-shortcuts";
import { shortcutLabel, shortcutIcon } from "@/sidebar-nav/shortcut-labels";

const titles = {
  main: "settings.appearance.sidebar.mainTitle",
  more: "settings.appearance.sidebar.more.title",
  hidden: "settings.appearance.sidebar.hiddenTitle",
} as const;
const destinations = ["main", "more", "hidden"] as const;
const hostIcon = menuSymbol(
  "desktopcomputer",
  <DensityIcon icon={Monitor} size="sm" color="foregroundMuted" />,
);
const pinIcon = menuSymbol(
  "add-shortcut",
  <DensityIcon icon={CirclePlus} size="md" color="foreground" />,
);
const removeIcon = menuSymbol(
  "remove-shortcut",
  <DensityIcon icon={CircleMinus} size="md" color="foreground" />,
);

function ShortcutSetting({
  row,
  place,
  first,
  last,
  edit,
}: {
  row: PhoneShortcut;
  place: ShortcutDestination;
  first: boolean;
  last: boolean;
  edit: (key: string, command: ShortcutCommand) => void;
}) {
  const { t } = useTranslation();
  const label = shortcutLabel(t, row);
  const key = row.key;
  const moveMain = useCallback(() => edit(key, "main"), [key, edit]);
  const moveMore = useCallback(() => edit(key, "more"), [key, edit]);
  const moveUp = useCallback(() => edit(key, "up"), [key, edit]);
  const moveDown = useCallback(() => edit(key, "down"), [key, edit]);
  const hide = useCallback(() => edit(key, "hidden"), [key, edit]);
  const pin = t("settings.appearance.sidebar.moveToMain");
  const unpin = t("settings.appearance.sidebar.moveToMore");
  const pinned = place === "main";
  const leading = useMemo(() => <Icon source={shortcutIcon(row)} size="sm" tone="muted" />, [row]);
  return (
    <SettingsRow label={label} leading={leading} testID={`sidebar-nav-item-${key}`}>
      <View style={styles.actions}>
        <ToolbarButton
          size="large"
          round
          label={`${pinned ? unpin : pin}, ${label}`}
          onPress={pinned ? moveMore : moveMain}
          testID={`sidebar-nav-pin-${key}`}
        >
          {pinned ? removeIcon : pinIcon}
        </ToolbarButton>
        <SettingsRowMenu
          label={t("settings.appearance.sidebar.shortcutActions", { label })}
          testID={`sidebar-nav-options-${key}`}
        >
          {!pinned ? <DropdownMenuItem onSelect={moveMain}>{pin}</DropdownMenuItem> : null}
          {place !== "more" ? (
            <DropdownMenuItem onSelect={moveMore}>{unpin}</DropdownMenuItem>
          ) : null}
          {!first ? (
            <DropdownMenuItem onSelect={moveUp} testID={`sidebar-nav-move-up-${key}`}>
              {t("settings.appearance.sidebar.moveUp")}
            </DropdownMenuItem>
          ) : null}
          {!last ? (
            <DropdownMenuItem onSelect={moveDown} testID={`sidebar-nav-move-down-${key}`}>
              {t("settings.appearance.sidebar.moveDown")}
            </DropdownMenuItem>
          ) : null}
          {place !== "hidden" && canHideShortcut(row) ? (
            <DropdownMenuItem onSelect={hide} testID={`sidebar-nav-hide-${key}`}>
              {t("settings.appearance.sidebar.hideShortcut")}
            </DropdownMenuItem>
          ) : null}
        </SettingsRowMenu>
      </View>
    </SettingsRow>
  );
}

export function PhoneSidebarSettings() {
  const { t } = useTranslation();
  const { shortcuts, edit, showHostStatus, setHostStatus, isLoading } = usePhoneShortcuts();
  const hostLabel = t("settings.appearance.sidebar.hostStatus");
  if (isLoading) return null;
  return (
    <>
      {destinations.map((place) => {
        const rows = shortcuts[place];
        if (place !== "main" && !rows.length) return null;
        return (
          <SettingsSection
            key={place}
            title={t(titles[place])}
            info={place === "main" ? t("settings.appearance.sidebar.mainHint") : undefined}
            testID={`sidebar-nav-section-${place}`}
          >
            <SettingsCard leadingIcons>
              {place === "main" ? (
                <SettingsRow label={hostLabel} leading={hostIcon}>
                  <Switch
                    value={showHostStatus}
                    onValueChange={setHostStatus}
                    accessibilityLabel={hostLabel}
                    testID="sidebar-host-status-toggle"
                  />
                </SettingsRow>
              ) : null}
              {rows.map((row, index) => (
                <ShortcutSetting
                  key={row.key}
                  row={row}
                  place={place}
                  first={index === 0}
                  last={index === rows.length - 1}
                  edit={edit}
                />
              ))}
            </SettingsCard>
          </SettingsSection>
        );
      })}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  actions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
}));
