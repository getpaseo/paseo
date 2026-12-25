import Download from "lucide-react-native/icons/download";
import MoreHorizontal from "lucide-react-native/icons/ellipsis";
import Power from "lucide-react-native/icons/power";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { bySizing, createControlGeometry } from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  useDropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { useIconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { menuRowBlockInset, menuRowContentInset } from "@/components/ui/menu";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { PluginCommands } from "./commands";
import { useChangeLabel, usePluginActivity } from "./host-copy";
import { PluginHostRow } from "./host-row";
import { InstalledPluginItems, UninstallItem, useInstalledActions } from "./installed-actions";
import { installedVersion, updateVersion } from "./listing";
import { PluginLogsSheet } from "./menus";
import type { PluginChange, PluginOperation } from "./operations";
import {
  connectedHosts,
  pluginHostRow,
  type HostCopy,
  type InstallObstacle,
  type PluginAcrossHosts,
  type PluginHost,
  type PluginHostRow as HostRowState,
} from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";

const MENU_WIDTH = 300;
const ThemedDownload = withUnistyles(Download);
const ThemedPower = withUnistyles(Power);
const ThemedMore = withUnistyles(MoreHorizontal);
const ThemedSpinner = withUnistyles(LoadingSpinner);
const updateIcon = <ThemedDownload size={14} uniProps={mutedIconColorMapping} />;
const powerIcon = <ThemedPower size={14} uniProps={mutedIconColorMapping} />;
const spinner = <ThemedSpinner size={14} uniProps={mutedIconColorMapping} />;

type InstalledState = Extract<HostRowState, { kind: "installed" }>["state"];

const OBSTACLE_LABELS = {
  failed: "settings.plugins.states.errorTitle",
  unsupported: "settings.plugins.gallery.hosts.cannotInstall.hostOutdated",
  local: "settings.plugins.gallery.hosts.cannotInstall.local",
  permission: "settings.plugins.gallery.hosts.cannotInstall.permission",
} as const satisfies Record<InstallObstacle, string>;

const INSTALLED_TONES: Partial<Record<InstalledState, "attention" | "danger">> = {
  failed: "danger",
  blocked: "attention",
  outdated: "attention",
};

function useInstalledStatus(copy: HostCopy, state: InstalledState): string {
  const { t } = useTranslation();
  switch (state) {
    case "failed":
      return t("settings.plugins.gallery.hosts.failed");
    case "blocked":
      return t("settings.plugins.clientExecution.blockedBadge");
    case "disabled":
      return t("settings.plugins.gallery.hosts.disabled");
    case "outdated":
      return t("settings.plugins.gallery.hosts.updateTo", { version: updateVersion(copy.update) });
    case "enabled":
      return t("settings.plugins.gallery.hosts.enabled");
  }
}

/** A host with nothing to press. */
function StaticHostRow({ serverId, children }: { serverId: string; children: ReactNode }) {
  return (
    <View style={styles.staticRow} testID={`plugin-host-${serverId}`}>
      {children}
    </View>
  );
}

/** A host that has the plugin. The whole row opens its actions; the dots say so. */
function InstalledHostRow({ copy, state }: { copy: HostCopy; state: InstalledState }) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const glyphSize = useIconButtonChromeGlyphSize("small", compact);
  const { host, plugin } = copy;
  const { serverId, label } = host;
  const { anchorRef, anchorProps, isOpen, open } = useDropdownMenuSubTrigger({ id: serverId });
  const actions = useInstalledActions(serverId, plugin, host.canManage);
  const status = useInstalledStatus(copy, state);
  const tone = INSTALLED_TONES[state];
  const detail = installedVersion(plugin) ?? t("settings.plugins.gallery.hosts.local");
  if (actions.length === 0)
    return (
      <StaticHostRow serverId={serverId}>
        <PluginHostRow
          serverId={serverId}
          label={label}
          detail={detail}
          status={status}
          tone={tone}
        />
      </StaticHostRow>
    );
  return (
    <View ref={anchorRef} collapsable={false} {...anchorProps}>
      <DropdownMenuItem
        active={isOpen}
        closeOnSelect={false}
        onSelect={open}
        accessibilityLabel={`${t("settings.plugins.gallery.hosts.actions", { host: label })}: ${detail} · ${status}`}
        testID={`plugin-host-${serverId}`}
      >
        <View style={styles.pressableRow}>
          <PluginHostRow
            serverId={serverId}
            label={label}
            detail={detail}
            status={status}
            tone={tone}
            highlighted={isOpen}
          >
            <View style={styles.more}>
              <ThemedMore
                size={glyphSize}
                uniProps={isOpen ? foregroundIconColorMapping : mutedIconColorMapping}
              />
            </View>
          </PluginHostRow>
        </View>
      </DropdownMenuItem>
    </View>
  );
}

/** A host that can install the plugin. */
function InstallableHostRow({
  host,
  retry,
  onInstall,
}: {
  host: PluginHost;
  retry: boolean;
  onInstall(hosts: readonly PluginHost[]): void;
}) {
  const { t } = useTranslation();
  const install = useCallback(() => onInstall([host]), [host, onInstall]);
  const action = t(
    retry ? "settings.plugins.gallery.actions.retry" : "settings.plugins.gallery.actions.install",
  );
  return (
    <DropdownMenuItem
      onSelect={install}
      accessibilityLabel={`${action} ${host.label}`}
      testID={`plugin-host-${host.serverId}`}
    >
      <View style={styles.pressableRow}>
        <PluginHostRow
          serverId={host.serverId}
          label={host.label}
          status={t("settings.plugins.gallery.hosts.notInstalled")}
        >
          <View style={styles.button}>
            <Text style={styles.buttonText}>{action}</Text>
          </View>
        </PluginHostRow>
      </View>
    </DropdownMenuItem>
  );
}

function OnlineHostRow({
  host,
  row,
  entry,
  onInstall,
}: {
  host: PluginHost;
  row: Exclude<HostRowState, { kind: "offline" }>;
  entry: PluginAcrossHosts;
  onInstall(hosts: readonly PluginHost[]): void;
}) {
  const { t } = useTranslation();
  const changeLabel = useChangeLabel();
  if (row.kind === "installed") return <InstalledHostRow copy={row.copy} state={row.state} />;
  if (row.kind === "installable")
    return <InstallableHostRow host={host} retry={row.retry} onInstall={onInstall} />;
  const changing = row.kind === "changing";
  const status = changing
    ? changeLabel(row.change)
    : t(OBSTACLE_LABELS[row.reason], {
        host: entry.copies.map((copy) => copy.host.label).join(", "),
      });
  return (
    <StaticHostRow serverId={host.serverId}>
      <PluginHostRow serverId={host.serverId} label={host.label} status={status}>
        {changing ? spinner : null}
      </PluginHostRow>
    </StaticHostRow>
  );
}

/** Everything that can be done to the plugin on one host. */
function HostActions({
  copy,
  operation,
  commands,
  onOpenLogs,
}: {
  copy: HostCopy;
  operation: PluginOperation | undefined;
  commands: PluginCommands;
  onOpenLogs(copy: HostCopy): void;
}) {
  const { t } = useTranslation();
  const { host, plugin } = copy;
  const actions = useInstalledActions(host.serverId, plugin, host.canManage);
  const pendingAction = operation?.status === "running" ? operation.kind : undefined;
  const busy = pendingAction !== undefined;
  const change = useCallback(
    (next: PluginChange) => commands.change(next, [copy]),
    [commands, copy],
  );
  const update = useCallback(() => commands.update([copy]), [commands, copy]);
  const toggle = useCallback(
    () => change(plugin.enabled ? "disable" : "enable"),
    [change, plugin.enabled],
  );
  const openLogs = useCallback(() => onOpenLogs(copy), [copy, onOpenLogs]);
  const remove = useCallback(() => void commands.remove([copy]), [commands, copy]);
  return (
    <>
      {copy.update ? (
        <DropdownMenuItem leading={updateIcon} onSelect={update} disabled={busy}>
          {t("settings.plugins.gallery.hosts.updateTo", { version: updateVersion(copy.update) })}
        </DropdownMenuItem>
      ) : null}
      {host.canManage ? (
        <DropdownMenuItem leading={powerIcon} onSelect={toggle} disabled={busy}>
          {t(
            plugin.enabled ? "settings.plugins.actions.disable" : "settings.plugins.actions.enable",
          )}
        </DropdownMenuItem>
      ) : null}
      <InstalledPluginItems
        serverId={host.serverId}
        plugin={plugin}
        actions={actions}
        pendingAction={pendingAction}
        onChange={change}
        onOpenLogs={openLogs}
      />
      {actions.includes("uninstall") ? (
        <UninstallItem pendingAction={pendingAction} onSelect={remove} />
      ) : null}
    </>
  );
}

/**
 * Which hosts have a plugin, on its row. The pill opens every host with its status and one control:
 * its actions, or Install. The pill counts the hosts while the plugin is being installed or updated.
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
  const [logs, setLogs] = useState<HostCopy | null>(null);
  const closeLogs = useCallback(() => setLogs(null), []);
  const { hosts, commands } = gallery;
  const subjects = { listingId: entry.listingId, pluginId: entry.id };
  const { run, progress } = usePluginActivity(gallery, subjects, entry);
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
  const label = progress ?? coverage;
  const rows = hosts.map((host) => ({
    host,
    row: pluginHostRow(host, entry, run.hosts.get(host.serverId)),
  }));
  const offline = rows.filter(({ row }) => row.kind === "offline");
  const pages = useMemo(
    () =>
      entry.copies.map((copy) => ({
        id: copy.host.serverId,
        title: copy.host.label,
        content: (
          <HostActions
            copy={copy}
            operation={run.hosts.get(copy.host.serverId)}
            commands={commands}
            onOpenLogs={setLogs}
          />
        ),
      })),
    [commands, entry.copies, run.hosts],
  );
  return (
    <>
      <DropdownMenu compactMode="sheet">
        <DropdownTrigger
          accessibilityRole="button"
          accessibilityLabel={`${t("settings.plugins.gallery.hosts.menu", { name })}: ${label}`}
          leading={progress ? spinner : undefined}
          testID={`plugin-hosts-${entry.id}`}
        >
          {label}
        </DropdownTrigger>
        <DropdownMenuContent
          side="bottom"
          align="end"
          width={MENU_WIDTH}
          sheetTitle={name}
          testID="plugin-hosts-menu"
          pages={pages}
        >
          {rows.map(({ host, row }) =>
            row.kind === "offline" ? null : (
              <OnlineHostRow
                key={host.serverId}
                host={host}
                row={row}
                entry={entry}
                onInstall={onInstall}
              />
            ),
          )}
          {offline.length > 0 ? (
            <View style={styles.offline}>
              {offline.map(({ host }) => (
                <View
                  key={host.serverId}
                  style={styles.offlineRow}
                  testID={`plugin-host-${host.serverId}`}
                >
                  <Text style={styles.offlineName} numberOfLines={1}>
                    {host.label}
                  </Text>
                  <Text style={styles.offlineText}>
                    {t("settings.plugins.gallery.hosts.offline")}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {logs ? (
        <PluginLogsSheet serverId={logs.host.serverId} plugin={logs.plugin} onClose={closeLogs} />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);
  const inset = menuRowContentInset(theme);
  const offlineText = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm };
  return {
    staticRow: { flexDirection: "row", paddingHorizontal: inset },
    // Takes back what the menu item adds, so both kinds of row are equally tall.
    pressableRow: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      marginVertical: -menuRowBlockInset(theme),
    },
    // Optical: the dots stop short of the glyph's box, so this puts them on the trailing rail.
    more: { marginRight: bySizing({ touch: -3, pointer: -2 }) },
    // The row is the button; this is what it looks like.
    button: {
      ...geometry.buttonSm,
      justifyContent: "center",
      borderWidth: 1,
      borderColor: theme.colors.borderAccent,
    },
    buttonText: { color: theme.colors.foreground, ...geometry.buttonTextSm },
    offline: {
      marginTop: theme.spacing[1],
      paddingVertical: theme.spacing[1],
      borderTopWidth: theme.borderWidth[1],
      borderTopColor: theme.colors.borderAccent,
    },
    // The names line up with the ones above, past the icon and its gap.
    offlineRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      minHeight: bySizing({ touch: 32, pointer: 24 }),
      paddingLeft: inset + 16 + theme.spacing[2],
      paddingRight: inset,
    },
    offlineName: { ...offlineText, flex: 1, minWidth: 0 },
    offlineText,
  };
});
