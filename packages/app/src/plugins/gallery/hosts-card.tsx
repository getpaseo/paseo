import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard, SettingsCardHeader } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { settingsStyles } from "@/styles/settings";
import type { PluginCommands } from "./commands";
import { HostActions, hostRowSpinner, useHostRowStatus } from "./host-menu";
import { PluginHostRow } from "./host-row";
import { OfflineHosts } from "./host-states";
import { useInstalledActions } from "./installed-actions";
import { MenuTrigger, PluginLogsSheet } from "./menus";
import type { PluginOperation, PluginRun } from "./operations";
import {
  pluginHostRow,
  type HostCopy,
  type OnlineHostRow,
  type PluginAcrossHosts,
  type PluginHost,
  type PluginOnHosts,
} from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";

interface HostRowProps {
  host: PluginHost;
  operation: PluginOperation | undefined;
  commands: PluginCommands;
  onInstall(hosts: readonly PluginHost[]): void;
  onOpenLogs(copy: HostCopy): void;
  onRemoved(): void;
}

function HostActionsMenu({
  copy,
  operation,
  commands,
  onOpenLogs,
  onRemoved,
}: { copy: HostCopy } & Omit<HostRowProps, "host" | "onInstall">) {
  const { t } = useTranslation();
  const { serverId, label, canManage } = copy.host;
  const actions = useInstalledActions(serverId, copy.plugin, canManage);
  if (actions.length === 0) return null;
  return (
    <DropdownMenu compactMode="sheet">
      <MenuTrigger
        label={t("settings.plugins.gallery.hosts.actions", { host: label })}
        testID={`plugin-host-actions-${serverId}`}
      />
      <DropdownMenuContent align="end" width={230} sheetTitle={label}>
        <HostActions
          copy={copy}
          operation={operation}
          commands={commands}
          onOpenLogs={onOpenLogs}
          onRemoved={onRemoved}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function InstallButton({
  host,
  retry,
  onInstall,
}: { retry: boolean } & Pick<HostRowProps, "host" | "onInstall">) {
  const { t } = useTranslation();
  const install = useCallback(() => onInstall([host]), [host, onInstall]);
  const label = t(
    retry ? "settings.plugins.gallery.actions.retry" : "settings.plugins.gallery.actions.install",
  );
  return (
    <Button
      variant="outline"
      size="sm"
      onPress={install}
      accessibilityLabel={`${label} ${host.label}`}
    >
      {label}
    </Button>
  );
}

function HostRow({
  row,
  entry,
  onInstall,
  ...rest
}: { row: OnlineHostRow; entry: PluginOnHosts } & HostRowProps) {
  const { host } = rest;
  const status = useHostRowStatus(row, entry);
  return (
    <View style={styles.row} testID={`plugin-host-${host.serverId}`}>
      <PluginHostRow serverId={host.serverId} label={host.label} {...status}>
        {row.kind === "changing" ? hostRowSpinner : null}
        {row.kind === "installed" ? <HostActionsMenu copy={row.copy} {...rest} /> : null}
        {row.kind === "installable" ? (
          <InstallButton host={host} retry={row.retry} onInstall={onInstall} />
        ) : null}
      </PluginHostRow>
    </View>
  );
}

/** Where a plugin is, on its page: every connected host with its status and one control. */
export function PluginHostsCard({
  gallery,
  entry,
  listingId,
  run,
  onInstall,
  onRemoved,
}: {
  gallery: PluginGallery;
  /** Undefined while no host has it; then its listing can be installed. */
  entry: PluginAcrossHosts | undefined;
  listingId: string | undefined;
  run: PluginRun;
  /** Asks before installing on these hosts. */
  onInstall(hosts: readonly PluginHost[]): void;
  /** After it was uninstalled from a host. */
  onRemoved(): void;
}) {
  const { t } = useTranslation();
  const [logs, setLogs] = useState<HostCopy | null>(null);
  const closeLogs = useCallback(() => setLogs(null), []);
  const { hosts, commands } = gallery;
  const plugin = useMemo<PluginOnHosts>(
    () => entry ?? { listingId, source: listingId, copies: [] },
    [entry, listingId],
  );
  const rows = hosts.map((host) => {
    const operation = run.hosts.get(host.serverId);
    return { host, operation, row: pluginHostRow(host, plugin, operation) };
  });
  return (
    <>
      <SettingsCard testID="plugin-page-hosts">
        <View style={styles.card}>
          <SettingsCardHeader>
            <Text style={settingsStyles.sectionHeaderTitle}>{t("settings.sections.hosts")}</Text>
            <OfflineHosts hosts={hosts} />
          </SettingsCardHeader>
          {rows.map(({ host, operation, row }) =>
            row.kind === "offline" ? null : (
              <HostRow
                key={host.serverId}
                host={host}
                row={row}
                entry={plugin}
                operation={operation}
                commands={commands}
                onInstall={onInstall}
                onOpenLogs={setLogs}
                onRemoved={onRemoved}
              />
            ),
          )}
        </View>
      </SettingsCard>
      {logs ? (
        <PluginLogsSheet serverId={logs.host.serverId} plugin={logs.plugin} onClose={closeLogs} />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: { paddingBottom: theme.spacing[1] },
  row: { flexDirection: "row", paddingHorizontal: theme.spacing[4] },
}));
