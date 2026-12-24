import Copy from "lucide-react-native/icons/copy";
import ExternalLink from "lucide-react-native/icons/external-link";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Stethoscope from "lucide-react-native/icons/stethoscope";
import Trash2 from "lucide-react-native/icons/trash";
import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { DiagnosticSheet } from "./diagnostic-sheet";
import { readBaseProviderId } from "./instance";
import { InstanceSheet } from "./instance-sheet";
import type { ProviderEntry } from "./provider-config";
import { readProviderMenuItems, type ProviderMenuItem } from "./provider-menu-items";

/**
 * A provider's actions, for whatever shows one provider. `items` go in a `DropdownMenuContent`;
 * `overlays` are the sheets the items open and go anywhere outside the menu.
 */
export function useProviderMenu({
  serverId,
  entry,
  removable,
  checking,
  onCheckAgain,
  onRemove,
  onDuplicated,
}: {
  serverId: string;
  entry: ProviderEntry;
  /** Config owns the provider, so Remove can delete it. */
  removable: boolean;
  /** A check is running. */
  checking: boolean;
  onCheckAgain: () => void;
  /** Asks first. */
  onRemove: () => void;
  onDuplicated: (providerId: string) => void;
}): { items: ReactNode; overlays: ReactNode } {
  const duplicates = useHostFeature(serverId, "providerInstances");
  const { config } = useDaemonConfig(serverId);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const openDiagnostic = useCallback(() => setDiagnosticOpen(true), []);
  const closeDiagnostic = useCallback(() => setDiagnosticOpen(false), []);
  const openDuplicate = useCallback(() => setDuplicateOpen(true), []);
  const closeDuplicate = useCallback(() => setDuplicateOpen(false), []);
  const handleDuplicated = useCallback(
    (providerId: string) => {
      setDuplicateOpen(false);
      onDuplicated(providerId);
    },
    [onDuplicated],
  );
  const docsUrl = entry.docsUrl;
  const openDocs = useCallback(() => {
    if (docsUrl) void openExternalUrl(docsUrl);
  }, [docsUrl]);

  const offered = readProviderMenuItems({
    entry,
    configured: config?.providers ?? null,
    duplicates,
    removable,
  });
  const items = offered.map((item) => (
    <MenuItem
      key={item}
      item={item}
      checking={checking}
      onSelect={
        {
          checkAgain: onCheckAgain,
          duplicate: openDuplicate,
          diagnostic: openDiagnostic,
          docs: openDocs,
          remove: onRemove,
        }[item]
      }
    />
  ));
  const baseId = config ? readBaseProviderId(entry, config.providers) : null;
  const overlays = (
    <>
      <DiagnosticSheet
        serverId={serverId}
        provider={entry.provider}
        visible={diagnosticOpen}
        onClose={closeDiagnostic}
      />
      {offered.includes("duplicate") && baseId !== null ? (
        <InstanceSheet
          serverId={serverId}
          visible={duplicateOpen}
          initialBaseId={baseId}
          onClose={closeDuplicate}
          onCreated={handleDuplicated}
        />
      ) : null}
    </>
  );
  return { items, overlays };
}

const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedCopy = withUnistyles(Copy);
const ThemedStethoscope = withUnistyles(Stethoscope);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedTrash2 = withUnistyles(Trash2);

const destructiveIconColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const checkIcon = <ThemedRotateCw size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const duplicateIcon = <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const diagnosticIcon = <ThemedStethoscope size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const docsIcon = <ThemedExternalLink size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const removeIcon = <ThemedTrash2 size={ICON_SIZE.sm} uniProps={destructiveIconColorMapping} />;

function MenuItem({
  item,
  checking,
  onSelect,
}: {
  item: ProviderMenuItem;
  checking: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  switch (item) {
    case "checkAgain":
      return (
        <DropdownMenuItem
          leading={checkIcon}
          onSelect={onSelect}
          disabled={checking}
          testID="provider-check-again"
        >
          {t("settings.providers.actions.checkAgain")}
        </DropdownMenuItem>
      );
    case "duplicate":
      return (
        <DropdownMenuItem leading={duplicateIcon} onSelect={onSelect} testID="provider-duplicate">
          {t("settings.providers.instance.duplicate")}
        </DropdownMenuItem>
      );
    case "diagnostic":
      return (
        <DropdownMenuItem
          leading={diagnosticIcon}
          onSelect={onSelect}
          testID="provider-diagnostic-report"
        >
          {t("settings.providers.detail.diagnosticReport")}
        </DropdownMenuItem>
      );
    case "docs":
      return (
        <DropdownMenuItem leading={docsIcon} onSelect={onSelect} testID="provider-docs">
          {t("settings.providers.detail.docs")}
        </DropdownMenuItem>
      );
    case "remove":
      return (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            leading={removeIcon}
            destructive
            onSelect={onSelect}
            testID="provider-remove"
          >
            {t("settings.providers.remove.confirm")}
          </DropdownMenuItem>
        </>
      );
  }
}
