import Download from "lucide-react-native/icons/download";
import Plus from "lucide-react-native/icons/plus";
import Power from "lucide-react-native/icons/power";
import Trash2 from "lucide-react-native/icons/trash";
import { useCallback, useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { createControlGeometry } from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { StatusBadge } from "@/components/ui/status-badge";
import { SwitchIndicator } from "@/components/ui/switch";
import { useIsCompactFormFactor } from "@/constants/layout";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import type { Theme } from "@/styles/theme";
import type { PluginCommands } from "./commands";
import { usePluginActivity, useWhere } from "./host-copy";
import { installedVersion } from "./listing";
import type { PluginOperation } from "./operations";
import {
  connectedHosts,
  installHostState,
  pluginHostActions,
  type HostCopy,
  type PluginAcrossHosts,
  type PluginHost,
} from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";

const MENU_WIDTH = 300;
const dangerIconMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });
const ThemedDownload = withUnistyles(Download);
const ThemedPlus = withUnistyles(Plus);
const ThemedPower = withUnistyles(Power);
const ThemedTrash = withUnistyles(Trash2);
const updateIcon = <ThemedDownload size={14} uniProps={mutedIconColorMapping} />;
const installIcon = <ThemedPlus size={14} uniProps={mutedIconColorMapping} />;
const powerIcon = <ThemedPower size={14} uniProps={mutedIconColorMapping} />;
const removeIcon = <ThemedTrash size={14} uniProps={dangerIconMapping} />;

function HostName({ host, version }: { host: PluginHost; version?: string }) {
  return (
    <View style={styles.host}>
      <Text style={styles.name} numberOfLines={1}>
        {host.label}
      </Text>
      {version ? <Text style={styles.version}>{version}</Text> : null}
    </View>
  );
}

/** A host that has the plugin. The whole row is its switch. */
function InstalledHostRow({
  copy,
  running,
  onChange,
}: {
  copy: HostCopy;
  running: boolean;
  onChange: PluginCommands["change"];
}) {
  const { t } = useTranslation();
  const { host, plugin } = copy;
  const leading = useMemo(
    () => <HostStatusIcon serverId={host.serverId} backdrop="surface1" />,
    [host.serverId],
  );
  const toggle = useCallback(
    () => onChange(plugin.enabled ? "disable" : "enable", [copy]),
    [copy, onChange, plugin.enabled],
  );
  const failed = copy.error !== undefined;
  const trailing = useMemo(
    () => (
      <View style={styles.trailing}>
        {failed ? (
          <StatusBadge label={t("settings.plugins.status.failed")} variant="error" size="xs" />
        ) : null}
        {copy.blocked ? (
          <StatusBadge
            label={t("settings.plugins.clientExecution.blockedBadge")}
            variant="warning"
            size="xs"
          />
        ) : null}
        <SwitchIndicator value={plugin.enabled} />
      </View>
    ),
    [copy.blocked, failed, plugin.enabled, t],
  );
  return (
    <DropdownMenuCheckboxItem
      checked={plugin.enabled}
      onToggle={toggle}
      disabled={running || !host.canManage}
      leading={leading}
      trailing={trailing}
      accessibilityLabel={host.label}
      testID={`plugin-host-${host.serverId}`}
    >
      <HostName host={host} version={installedVersion(plugin)} />
    </DropdownMenuCheckboxItem>
  );
}

/** A host without the plugin: it installs there, or says why it cannot. */
function MissingHostRow({
  host,
  entry,
  operation,
  onInstall,
}: {
  host: PluginHost;
  entry: PluginAcrossHosts;
  operation: PluginOperation | undefined;
  onInstall(hosts: readonly PluginHost[]): void;
}) {
  const { t } = useTranslation();
  const leading = useMemo(
    () => <HostStatusIcon serverId={host.serverId} backdrop="surface1" />,
    [host.serverId],
  );
  const state = installHostState(host, entry, entry);
  const available = state === "available";
  const retry = operation?.status === "failed";
  let action = t("settings.plugins.gallery.hosts.offline");
  if (retry) action = t("settings.plugins.gallery.actions.retry");
  else if (available) action = t("settings.plugins.gallery.actions.install");
  // A local folder is on its host's disk only, so no host can install it.
  else if (host.state === "ready" && (!entry.source || !host.canManage))
    action = t("settings.plugins.gallery.hosts.notInstalled");
  else if (state === "unsupported") action = t("settings.plugins.gallery.hosts.updateHost");
  const install = useCallback(() => onInstall([host]), [host, onInstall]);
  const trailing = useMemo(
    () =>
      available ? (
        <View style={styles.button}>
          <Text style={styles.buttonText}>{action}</Text>
        </View>
      ) : (
        <Text style={styles.version}>{action}</Text>
      ),
    [action, available],
  );
  return (
    <DropdownMenuItem
      onSelect={install}
      disabled={!available}
      leading={leading}
      trailing={trailing}
      accessibilityLabel={`${action} ${host.label}`}
      testID={`plugin-host-${host.serverId}`}
    >
      <HostName host={host} />
    </DropdownMenuItem>
  );
}

function BulkItems({
  entry,
  hosts,
  commands,
  onInstall,
}: {
  entry: PluginAcrossHosts;
  hosts: readonly PluginHost[];
  commands: PluginCommands;
  onInstall(hosts: readonly PluginHost[]): void;
}): ReactElement | null {
  const { t } = useTranslation();
  const where = useWhere();
  const actions = pluginHostActions(entry, hosts);
  const { install, update, turnOn, turnOff, remove } = actions;
  const onUpdate = useCallback(() => commands.update(update), [commands, update]);
  const onInstallRest = useCallback(() => onInstall(install), [install, onInstall]);
  const onTurnOn = useCallback(() => commands.change("enable", turnOn), [commands, turnOn]);
  const onTurnOff = useCallback(() => commands.change("disable", turnOff), [commands, turnOff]);
  const onRemove = useCallback(() => void commands.remove(remove), [commands, remove]);
  // One host's switch is already on its row.
  const canTurnOn = turnOn.length > 1;
  const canTurnOff = turnOff.length > 1;
  const changes = update.length > 0 || install.length > 0 || canTurnOn || canTurnOff;
  if (!changes && remove.length === 0) return null;
  return (
    <>
      <DropdownMenuSeparator />
      {update.length > 0 ? (
        <DropdownMenuItem leading={updateIcon} onSelect={onUpdate} testID="plugin-hosts-update">
          {t("settings.plugins.gallery.hosts.updateOn", {
            where: where(update.map((copy) => copy.host)),
          })}
        </DropdownMenuItem>
      ) : null}
      {install.length > 0 ? (
        <DropdownMenuItem
          leading={installIcon}
          onSelect={onInstallRest}
          testID="plugin-hosts-install"
        >
          {install.length === 1
            ? t("settings.plugins.gallery.hosts.installOn", { where: where(install) })
            : t("settings.plugins.gallery.hosts.installRemaining", { count: install.length })}
        </DropdownMenuItem>
      ) : null}
      {canTurnOn ? (
        <DropdownMenuItem leading={powerIcon} onSelect={onTurnOn} testID="plugin-hosts-turn-on">
          {t("settings.plugins.gallery.hosts.turnOnMany", { count: turnOn.length })}
        </DropdownMenuItem>
      ) : null}
      {canTurnOff ? (
        <DropdownMenuItem leading={powerIcon} onSelect={onTurnOff} testID="plugin-hosts-turn-off">
          {t("settings.plugins.gallery.hosts.turnOffMany", { count: turnOff.length })}
        </DropdownMenuItem>
      ) : null}
      {changes && remove.length > 0 ? <DropdownMenuSeparator /> : null}
      {remove.length > 0 ? (
        <DropdownMenuItem
          destructive
          leading={removeIcon}
          onSelect={onRemove}
          testID="plugin-hosts-uninstall"
        >
          {remove.length === 1
            ? t("settings.plugins.gallery.hosts.uninstallFrom", { host: remove[0]!.host.label })
            : t("settings.plugins.gallery.hosts.uninstallFromMany", { count: remove.length })}
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

/**
 * Which hosts have a plugin, on its row. The pill opens every host with its switch or Install, and
 * the changes that reach several hosts at once. While the plugin is being installed, updated or
 * removed the pill counts the hosts instead.
 */
export function PluginHostMenu({
  gallery,
  entry,
  name,
  onInstall,
}: {
  gallery: PluginGallery;
  entry: PluginAcrossHosts;
  name: string;
  /** Asks before installing on these hosts. */
  onInstall(hosts: readonly PluginHost[]): void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const { hosts, commands } = gallery;
  const subjects = { listingId: entry.listingId, pluginId: entry.id };
  const { run, progress } = usePluginActivity(gallery, subjects, entry);
  if (progress)
    return (
      <Button variant="outline" loading testID={`plugin-hosts-${entry.id}`}>
        {progress}
      </Button>
    );
  const installed = entry.copies.length;
  const total = connectedHosts(hosts).length;
  let coverage = t("settings.plugins.gallery.hosts.count", { count: installed });
  if (installed < total)
    coverage = t(
      compact
        ? "settings.plugins.gallery.hosts.coverageShort"
        : "settings.plugins.gallery.hosts.coverage",
      { installed, total },
    );
  return (
    <DropdownMenu compactMode="sheet">
      <DropdownTrigger
        accessibilityRole="button"
        accessibilityLabel={`${t("settings.plugins.gallery.hosts.menu", { name })}: ${coverage}`}
        testID={`plugin-hosts-${entry.id}`}
      >
        {coverage}
      </DropdownTrigger>
      <DropdownMenuContent side="bottom" align="end" width={MENU_WIDTH} sheetTitle={name}>
        {hosts.map((host) => {
          const copy = entry.copies.find((item) => item.host.serverId === host.serverId);
          const operation = run.hosts.get(host.serverId);
          return copy ? (
            <InstalledHostRow
              key={host.serverId}
              copy={copy}
              running={operation?.status === "running"}
              onChange={commands.change}
            />
          ) : (
            <MissingHostRow
              key={host.serverId}
              host={host}
              entry={entry}
              operation={operation}
              onInstall={onInstall}
            />
          );
        })}
        <BulkItems entry={entry} hosts={hosts} commands={commands} onInstall={onInstall} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);
  return {
    host: { flex: 1, flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
    name: { flexShrink: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
    version: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
    trailing: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
    // The row is the button; this is what it looks like. It adds no height to the row.
    button: {
      ...geometry.buttonSm,
      justifyContent: "center",
      marginVertical: -theme.spacing[1],
      borderWidth: 1,
      borderColor: theme.colors.borderAccent,
    },
    buttonText: { color: theme.colors.foreground, ...geometry.buttonTextSm },
  };
});
