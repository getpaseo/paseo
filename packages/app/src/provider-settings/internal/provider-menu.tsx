import Copy from "lucide-react-native/icons/copy";
import ExternalLink from "lucide-react-native/icons/external-link";
import Pencil from "lucide-react-native/icons/pencil";
import Power from "lucide-react-native/icons/power";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import Stethoscope from "lucide-react-native/icons/stethoscope";
import Trash2 from "lucide-react-native/icons/trash";
import { useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { canSetEnabled } from "./blocker";
import { DiagnosticSheet } from "./diagnostic-sheet";
import { InstanceSheet } from "./instance-sheet";
import { ProviderCommandSheet } from "./provider-command-sheet";
import type { ProviderEntry } from "./provider-config";
import { readProviderView, useRenamable, type ProviderDetailState } from "./provider-detail";
import { readProviderMenuItems, type ProviderMenuItem } from "./provider-menu-items";
import type { ProviderRefresh } from "./provider-refresh";
import { ProviderRenameSheet } from "./provider-rename-sheet";
import { useSheetOpening } from "./sheet-opening";

/**
 * A provider's ⋮ menu, the same wherever one provider is shown. `menu.items` go in a
 * `DropdownMenuContent`; `overlays` are the sheets the items open and go anywhere outside the menu.
 */
export function useProviderMenu({
  serverId,
  detail,
  entry,
  onOpenProvider,
  confirmDuplicate,
}: {
  serverId: string;
  detail: ProviderDetailState;
  entry: ProviderEntry;
  /** Opens the provider a Duplicate made. */
  onOpenProvider: (providerId: string) => void;
  /** Guards opening Duplicate when the current provider has unsaved settings edits. */
  confirmDuplicate?: (action: () => void) => void;
}): {
  menu: { label: string; items: ReactNode; disabled: boolean };
  overlays: ReactNode;
} {
  const instances = useHostFeature(serverId, "providerInstances");
  const { config } = useDaemonConfig(serverId);
  const renamable = useRenamable(serverId, entry);
  const diagnostic = useSheetOpening();
  const duplication = useSheetOpening();
  const commandEdit = useSheetOpening();
  const { t } = useTranslation();
  const { open: openDuplicationSheet, close: closeDuplication } = duplication;
  const openDuplication = useCallback(() => {
    if (confirmDuplicate) confirmDuplicate(openDuplicationSheet);
    else openDuplicationSheet();
  }, [confirmDuplicate, openDuplicationSheet]);
  const handleDuplicated = useCallback(
    (providerId: string) => {
      closeDuplication();
      onOpenProvider(providerId);
    },
    [closeDuplication, onOpenProvider],
  );
  const { refresh } = readProviderView({ detail, entry, instances });
  const { actions, standing } = readProviderMenuItems({
    entry,
    switchable: canSetEnabled(entry, detail.installation.state),
    enabled: detail.enabled,
    configured: config?.providers ?? null,
    duplicates: instances,
    renamable,
    removable: detail.canRemove(entry),
  });
  const renderItem = (item: ProviderMenuItem) => {
    switch (item.kind) {
      case "checkAgain":
        return <CheckAgainItem key={item.kind} refresh={refresh} />;
      case "duplicate":
        return (
          <DropdownMenuItem
            key={item.kind}
            leading={duplicateIcon}
            onSelect={openDuplication}
            testID="provider-duplicate"
          >
            {t("settings.providers.instance.duplicate")}
          </DropdownMenuItem>
        );
      case "rename":
        return (
          <DropdownMenuItem
            key={item.kind}
            leading={renameIcon}
            onSelect={detail.startRenaming}
            testID="provider-menu-rename"
          >
            {t("settings.providers.actions.rename")}
          </DropdownMenuItem>
        );
      case "editCommand":
        return (
          <DropdownMenuItem
            key={item.kind}
            leading={commandIcon}
            onSelect={commandEdit.open}
            testID="provider-edit-command"
          >
            {t("settings.providers.actions.editCommand")}
          </DropdownMenuItem>
        );
      case "diagnostic":
        return (
          <DropdownMenuItem
            key={item.kind}
            leading={diagnosticIcon}
            onSelect={diagnostic.open}
            testID="provider-diagnostic-report"
          >
            {t("settings.providers.detail.diagnosticReport")}
          </DropdownMenuItem>
        );
      case "docs":
        return <DocsItem key={item.kind} url={item.url} />;
      case "setEnabled":
        return (
          <SetEnabledItem
            key={item.kind}
            enabled={item.enabled}
            onSetEnabled={detail.setEnabled}
            disabled={detail.toggling || detail.removing}
          />
        );
      case "remove":
        return (
          <DropdownMenuItem
            key={item.kind}
            leading={removeIcon}
            destructive
            onSelect={detail.remove}
            testID="provider-remove"
          >
            {t("settings.providers.remove.confirm")}
          </DropdownMenuItem>
        );
    }
  };
  const items = (
    <>
      {actions.map(renderItem)}
      {standing.length > 0 ? <DropdownMenuSeparator /> : null}
      {standing.map(renderItem)}
    </>
  );
  const duplicate = actions.find((item) => item.kind === "duplicate");
  const overlays = (
    <>
      {/* A sheet mounts when first opened, so a list of providers does not hold one of each per row. */}
      {diagnostic.opening > 0 ? (
        <DiagnosticSheet
          serverId={serverId}
          provider={entry.provider}
          visible={diagnostic.visible}
          onClose={diagnostic.close}
        />
      ) : null}
      {duplicate && duplication.opening > 0 ? (
        <InstanceSheet
          serverId={serverId}
          visible={duplication.visible}
          opening={duplication.opening}
          initialBaseId={duplicate.baseId}
          onClose={duplication.close}
          onCreated={handleDuplicated}
        />
      ) : null}
      {commandEdit.opening > 0 ? (
        <ProviderCommandSheet
          serverId={serverId}
          providerId={entry.provider}
          visible={commandEdit.visible}
          opening={commandEdit.opening}
          onClose={commandEdit.close}
        />
      ) : null}
      {renamable ? (
        <ProviderRenameSheet
          serverId={serverId}
          entry={entry}
          {...detail.renameSheet}
          onClose={detail.stopRenaming}
        />
      ) : null}
    </>
  );
  return {
    menu: {
      label: t("settings.providers.actions.menu", { name: detail.label }),
      items,
      disabled: detail.removing,
    },
    overlays,
  };
}

const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedCopy = withUnistyles(Copy);
const ThemedPencil = withUnistyles(Pencil);
const ThemedSquareTerminal = withUnistyles(SquareTerminal);
const ThemedStethoscope = withUnistyles(Stethoscope);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedPower = withUnistyles(Power);
const ThemedTrash2 = withUnistyles(Trash2);

const destructiveIconColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const checkIcon = <ThemedRotateCw size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const duplicateIcon = <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const renameIcon = <ThemedPencil size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const commandIcon = <ThemedSquareTerminal size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const diagnosticIcon = <ThemedStethoscope size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const docsIcon = <ThemedExternalLink size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const powerIcon = <ThemedPower size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const removeIcon = <ThemedTrash2 size={ICON_SIZE.sm} uniProps={destructiveIconColorMapping} />;

function CheckAgainItem({ refresh }: { refresh: ProviderRefresh }) {
  const { t } = useTranslation();
  return (
    <DropdownMenuItem
      leading={checkIcon}
      onSelect={refresh.run}
      disabled={refresh.busy}
      testID="provider-check-again"
    >
      {t("settings.providers.actions.checkAgain")}
    </DropdownMenuItem>
  );
}

function SetEnabledItem({
  enabled,
  onSetEnabled,
  disabled,
}: {
  /** What choosing the item turns the provider to. */
  enabled: boolean;
  onSetEnabled: (enabled: boolean) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const select = useCallback(() => onSetEnabled(enabled), [enabled, onSetEnabled]);
  return (
    <DropdownMenuItem
      leading={powerIcon}
      onSelect={select}
      disabled={disabled}
      testID="provider-set-enabled"
    >
      {t(enabled ? "settings.providers.actions.enable" : "settings.providers.actions.disable")}
    </DropdownMenuItem>
  );
}

function DocsItem({ url }: { url: string }) {
  const { t } = useTranslation();
  const open = useCallback(() => void openExternalUrl(url), [url]);
  return (
    <DropdownMenuItem leading={docsIcon} onSelect={open} testID="provider-docs">
      {t("settings.providers.detail.docs")}
    </DropdownMenuItem>
  );
}
