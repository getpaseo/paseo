import Copy from "lucide-react-native/icons/copy";
import ExternalLink from "lucide-react-native/icons/external-link";
import Pencil from "lucide-react-native/icons/pencil";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Stethoscope from "lucide-react-native/icons/stethoscope";
import Trash2 from "lucide-react-native/icons/trash";
import { Fragment, useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { DiagnosticSheet } from "./diagnostic-sheet";
import { InstanceSheet } from "./instance-sheet";
import type { ProviderEntry } from "./provider-config";
import { readProviderMenuItems } from "./provider-menu-items";
import type { ProviderRefresh } from "./provider-refresh";

/**
 * A provider's actions, for whatever shows one provider. `items` go in a `DropdownMenuContent`;
 * `overlays` are the sheets the items open and go anywhere outside the menu.
 */
export function useProviderMenu({
  serverId,
  entry,
  removable,
  refresh,
  onRename,
  onRemove,
  onDuplicated,
}: {
  serverId: string;
  entry: ProviderEntry;
  /** Config owns the provider, so Remove can delete it. */
  removable: boolean;
  /** What Check again runs, and whether a check is already running. */
  refresh: ProviderRefresh;
  /** Null for a provider whose name is not the user's to change. */
  onRename: (() => void) | null;
  /** Asks first. */
  onRemove: () => void;
  onDuplicated: (providerId: string) => void;
}): { items: ReactNode; overlays: ReactNode } {
  const duplicates = useHostFeature(serverId, "providerInstances");
  const { config } = useDaemonConfig(serverId);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const { t } = useTranslation();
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
  const offered = readProviderMenuItems({
    entry,
    configured: config?.providers ?? null,
    duplicates,
    renamable: onRename !== null,
    removable,
  });
  const items = offered.map((item) => {
    switch (item.kind) {
      case "checkAgain":
        return <CheckAgainItem key={item.kind} refresh={refresh} />;
      case "duplicate":
        return (
          <DropdownMenuItem
            key={item.kind}
            leading={duplicateIcon}
            onSelect={openDuplicate}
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
            onSelect={onRename ?? undefined}
            testID="provider-menu-rename"
          >
            {t("settings.providers.actions.rename")}
          </DropdownMenuItem>
        );
      case "diagnostic":
        return (
          <DropdownMenuItem
            key={item.kind}
            leading={diagnosticIcon}
            onSelect={openDiagnostic}
            testID="provider-diagnostic-report"
          >
            {t("settings.providers.detail.diagnosticReport")}
          </DropdownMenuItem>
        );
      case "docs":
        return <DocsItem key={item.kind} url={item.url} />;
      case "remove":
        return (
          <Fragment key={item.kind}>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              leading={removeIcon}
              destructive
              onSelect={onRemove}
              testID="provider-remove"
            >
              {t("settings.providers.remove.confirm")}
            </DropdownMenuItem>
          </Fragment>
        );
    }
  });
  const duplicate = offered.find((item) => item.kind === "duplicate");
  const overlays = (
    <>
      <DiagnosticSheet
        serverId={serverId}
        provider={entry.provider}
        visible={diagnosticOpen}
        onClose={closeDiagnostic}
      />
      {duplicate ? (
        <InstanceSheet
          serverId={serverId}
          visible={duplicateOpen}
          initialBaseId={duplicate.baseId}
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
const ThemedPencil = withUnistyles(Pencil);
const ThemedStethoscope = withUnistyles(Stethoscope);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedTrash2 = withUnistyles(Trash2);

const destructiveIconColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const checkIcon = <ThemedRotateCw size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const duplicateIcon = <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const renameIcon = <ThemedPencil size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const diagnosticIcon = <ThemedStethoscope size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const docsIcon = <ThemedExternalLink size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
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

function DocsItem({ url }: { url: string }) {
  const { t } = useTranslation();
  const open = useCallback(() => void openExternalUrl(url), [url]);
  return (
    <DropdownMenuItem leading={docsIcon} onSelect={open} testID="provider-docs">
      {t("settings.providers.detail.docs")}
    </DropdownMenuItem>
  );
}
