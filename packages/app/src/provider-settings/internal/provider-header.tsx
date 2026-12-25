import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import Pencil from "lucide-react-native/icons/pencil";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SheetHeaderMenuButton } from "@/components/adaptive-modal-sheet";
import { SettingsRowMenu } from "@/components/settings";
import { bySizing } from "@/components/ui/control-sizing";
import { ICON_BUTTON_SIZES } from "@/components/ui/control-geometry";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeHang,
} from "@/components/ui/icon-button-chrome";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { Switch } from "@/components/ui/switch";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import type { ProviderEntry } from "./provider-config";
import { readProviderView, type ProviderDetailState } from "./provider-detail";
import { useProviderMenu } from "./provider-menu";
import { ProviderRenameSheet } from "./provider-rename-sheet";
import { readProviderStatus } from "./provider-status";
import { ProviderStatusLine } from "./provider-status-line";

/** The status line under a provider's name, on a page or in a sheet. */
export function ProviderHeaderStatus({
  serverId,
  detail,
  entry,
}: {
  serverId: string;
  detail: ProviderDetailState;
  entry: ProviderEntry;
}) {
  const instances = useHostFeature(serverId, "providerInstances");
  const view = readProviderView({ detail, entry, instances });
  const status = readProviderStatus({
    entry,
    installation: view.installation,
    missingSecret: view.missingSecret,
    checking: view.refresh.busy,
    removing: detail.removing,
  });
  return (
    <ProviderStatusLine
      label={detail.label}
      status={status}
      refresh={view.checkedIn === "status" ? view.refresh : null}
    />
  );
}

/** A duplicate's name and description are the user's, once the host's config says what they are. */
function useRenamable(serverId: string, entry: ProviderEntry): boolean {
  const instances = useHostFeature(serverId, "providerInstances");
  const { config } = useDaemonConfig(serverId);
  return instances && Boolean(entry.extends) && config !== null;
}

/** The pencil after the name of a provider the user can rename. */
export function ProviderHeaderRename({
  serverId,
  detail,
  entry,
}: {
  serverId: string;
  detail: ProviderDetailState;
  entry: ProviderEntry;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  if (!useRenamable(serverId, entry)) return null;
  return (
    <View style={styles.pencil}>
      <ToolbarButton
        label={t("settings.providers.actions.renameNamed", { name: detail.label })}
        compact={isCompact}
        disabled={detail.removing}
        onPress={detail.startRenaming}
        testID="provider-rename"
      >
        <ThemedPencil
          size={iconButtonChromeGlyphSize("small", isCompact)}
          uniProps={mutedIconColorMapping}
        />
      </ToolbarButton>
    </View>
  );
}

/** A provider's menu and Enabled switch, at the trailing edge of its header. */
export function ProviderHeaderActions({
  serverId,
  detail,
  entry,
  frame,
  onOpenProvider,
}: {
  serverId: string;
  detail: ProviderDetailState;
  entry: ProviderEntry;
  /** A sheet header's buttons are its own, larger than a page's. */
  frame: "page" | "sheet";
  onOpenProvider: (providerId: string) => void;
}) {
  const { t } = useTranslation();
  const instances = useHostFeature(serverId, "providerInstances");
  const renamable = useRenamable(serverId, entry);
  const menu = useProviderMenu({
    serverId,
    entry,
    removable: detail.canRemove(entry),
    refresh: readProviderView({ detail, entry, instances }).refresh,
    onRename: renamable ? detail.startRenaming : null,
    onRemove: detail.remove,
    onDuplicated: onOpenProvider,
  });
  const menuLabel = t("settings.providers.actions.menu", { name: detail.label });
  return (
    <View style={styles.actions}>
      {frame === "sheet" ? (
        <DropdownMenu compactMode="sheet">
          <SheetHeaderMenuButton
            icon={MoreVertical}
            label={menuLabel}
            disabled={detail.removing}
            testID="provider-menu"
          />
          <DropdownMenuContent side="bottom" align="end" width={220}>
            {menu.items}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <SettingsRowMenu label={menuLabel} inline disabled={detail.removing} testID="provider-menu">
          {menu.items}
        </SettingsRowMenu>
      )}
      <Switch
        value={entry.enabled}
        onValueChange={detail.setEnabled}
        disabled={detail.toggling || detail.removing}
        accessibilityLabel={t("settings.providers.enableProvider", { name: detail.label })}
      />
      {menu.overlays}
      {renamable ? (
        <ProviderRenameSheet
          serverId={serverId}
          entry={entry}
          {...detail.renameSheet}
          onClose={detail.stopRenaming}
        />
      ) : null}
    </View>
  );
}

const ThemedPencil = withUnistyles(Pencil);

const styles = StyleSheet.create((theme) => ({
  // Lays out as the glyph alone, so the name's line keeps its height and the glyph sits one gap
  // after the name; the hit area hangs past it on every side.
  pencil: {
    flexShrink: 0,
    marginHorizontal: iconButtonChromeHang("small"),
    marginVertical: bySizing({
      touch: -ICON_BUTTON_SIZES.small.touch / 2,
      pointer: -ICON_BUTTON_SIZES.small.pointer / 2,
    }),
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));
