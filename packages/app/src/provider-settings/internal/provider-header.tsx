import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SheetHeaderMenuButton } from "@/components/adaptive-modal-sheet";
import { SettingsRowMenu } from "@/components/settings";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { useHostFeature } from "@/runtime/host-features";
import type { ProviderEntry } from "./provider-config";
import { readProviderView, type ProviderDetailState } from "./provider-detail";
import { useProviderMenu } from "./provider-menu";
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
  const menu = useProviderMenu({
    serverId,
    entry,
    removable: detail.canRemove(entry),
    refresh: readProviderView({ detail, entry, instances }).refresh,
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
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));
