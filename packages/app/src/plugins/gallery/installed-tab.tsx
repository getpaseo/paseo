import { router } from "expo-router";
import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { formatPluginInstallation } from "@getpaseo/protocol/plugin-source-reference";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { SettingsCard, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useIsCompactFormFactor } from "@/constants/layout";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { usePluginActivity, useWhere } from "./host-copy";
import { PluginHostMenu } from "./host-menu";
import { OfflineHosts } from "./host-states";
import { installedPluginChoice, type InstallTarget } from "./install-target";
import {
  installedVersion,
  listingAuthor,
  listingAuthorAvatar,
  listingText,
  shortRevision,
  updateVersion,
} from "./listing";
import {
  pluginExceptions,
  type HostCopy,
  type PluginAcrossHosts,
  type PluginHost,
} from "./plugin-hosts";
import { PluginRow, type PluginRowNote } from "./plugin-row";
import type { MergedPluginDirectory } from "./queries";
import { buildPluginPageRoute } from "./routes";
import type { PluginGallery } from "./use-plugin-gallery";

export function installedPluginDescription(
  plugin: PluginListItem,
  listing: PluginListing | undefined,
  language: string,
): string | undefined {
  const listingDescription = listing ? listingText(listing, language).description : undefined;
  return listingDescription && listingDescription.trim().length > 0
    ? listingDescription
    : plugin.description;
}

export function matchesInstalledQuery(
  plugin: PluginListItem,
  listing: PluginListing | undefined,
  language: string,
  query: string,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  const localized = listing ? listingText(listing, language) : undefined;
  return [
    plugin.id,
    plugin.name ?? "",
    plugin.description ?? "",
    ...(localized ? [localized.name, localized.description] : []),
  ]
    .join("\n")
    .toLowerCase()
    .includes(normalized);
}

interface EntryRowProps {
  gallery: PluginGallery;
  entry: PluginAcrossHosts;
  listing?: PluginListing;
  directory: MergedPluginDirectory;
}

/**
 * How the registry of the first host a plugin is on lists it, so the row shows what the page it
 * opens does. Another host's directory answers when that one does not list it.
 */
function listingOf(entry: PluginAcrossHosts, directory: MergedPluginDirectory) {
  const { listingId, copies } = entry;
  const reader = listingId ? directory.readerOf(listingId, copies[0]!.host.serverId) : undefined;
  return { serverId: reader?.serverId, listing: reader?.listing };
}

/** What every row for an installed plugin shows and opens: its page on the first host it is on. */
function useEntryRow({ entry, listing, directory }: EntryRowProps) {
  const name = pluginDisplayName(entry.plugin);
  const { serverId } = entry.copies[0]!.host;
  const open = useCallback(
    () => router.push(buildPluginPageRoute(serverId, entry.id)),
    [entry.id, serverId],
  );
  const { listingId } = entry;
  const prepare = useCallback(() => {
    if (listingId) directory.prefetch(listingId, serverId);
  }, [directory, listingId, serverId]);
  return {
    name,
    icon: listing?.icon,
    accessibilityLabel: name,
    onPress: open,
    onPrepareOpen: prepare,
  };
}

/** The one value the copies share, or undefined where the hosts differ. */
function shared<Value>(copies: readonly HostCopy[], read: (copy: HostCopy) => Value) {
  const values = new Set(copies.map(read));
  return values.size === 1 ? [...values][0] : undefined;
}

/** "author · version" for a listed plugin; where it was installed from otherwise. */
function installedMeta({ plugin, copies }: PluginAcrossHosts, listing: PluginListing | undefined) {
  if (!plugin.installation) return plugin.path;
  if (!listing) return formatPluginInstallation(plugin.installation);
  const version = shared(copies, (copy) => installedVersion(copy.plugin));
  return version ? `${listingAuthor(listing)} · ${version}` : listingAuthor(listing);
}

/** "1.1.0 → 1.2.0 · mac-mini": the versions where the hosts agree, and where the update goes. */
function useUpdateMeta(gallery: PluginGallery, copies: readonly HostCopy[]) {
  const { t } = useTranslation();
  const from = shared(copies, ({ update }) => shortRevision(update?.current?.currentRevision));
  const to = shared(copies, ({ update }) => updateVersion(update));
  const parts = [from && to ? `${from} → ${to}` : to];
  if (gallery.hosts.length > 1)
    parts.push(
      copies.length === 1
        ? copies[0]!.host.label
        : t("settings.plugins.gallery.hosts.count", { count: copies.length }),
    );
  return parts.filter(Boolean).join(" · ");
}

function UpdateRow(props: EntryRowProps) {
  const { t } = useTranslation();
  const { gallery, entry } = props;
  const row = useEntryRow(props);
  const { progress, updateError } = usePluginActivity(gallery, { pluginId: entry.id }, entry);
  const meta = useUpdateMeta(gallery, entry.outdated);
  const { commands } = gallery;
  const readyOutdated = useMemo(
    () => entry.outdated.filter((copy) => copy.host.state === "ready"),
    [entry.outdated],
  );
  const update = useCallback(() => commands.update(readyOutdated), [commands, readyOutdated]);
  const label = updateError
    ? t("settings.plugins.gallery.actions.retry")
    : t("settings.plugins.gallery.actions.update");
  return (
    <PluginRow
      {...row}
      meta={meta}
      error={progress ? undefined : updateError}
      testID={`plugin-update-${entry.id}`}
    >
      <Button
        variant="outline"
        onPress={update}
        loading={progress !== undefined}
        disabled={readyOutdated.length === 0}
      >
        {progress ?? label}
      </Button>
    </PluginRow>
  );
}

function PluginBadges({ copy, required }: { copy?: HostCopy; required: boolean }): ReactNode {
  const { t } = useTranslation();
  return (
    <>
      {required ? (
        <StatusBadge label={t("settings.plugins.status.required")} variant="muted" size="xs" />
      ) : null}
      {copy?.error !== undefined ? (
        <StatusBadge label={t("settings.plugins.status.failed")} variant="error" size="xs" />
      ) : null}
      {copy?.blocked ? (
        <StatusBadge
          label={t("settings.plugins.clientExecution.blockedBadge")}
          variant="warning"
          size="xs"
        />
      ) : null}
    </>
  );
}

/** A plugin on the only host: its switch, and any trouble as a badge and the error. */
function InstalledRow({ copy, ...props }: EntryRowProps & { copy: HostCopy }) {
  const { t, i18n } = useTranslation();
  const { gallery, entry, listing } = props;
  const { commands } = gallery;
  const { plugin } = copy;
  const row = useEntryRow(props);
  const { run } = usePluginActivity(gallery, { pluginId: entry.id }, entry);
  const toggle = useCallback(
    (enabled: boolean) => commands.change(enabled ? "enable" : "disable", [copy]),
    [commands, copy],
  );
  const badge = useMemo(
    () => <PluginBadges copy={copy} required={plugin.required === true} />,
    [copy, plugin.required],
  );
  return (
    <PluginRow
      {...row}
      badge={badge}
      description={installedPluginDescription(plugin, listing, i18n.language)}
      meta={installedMeta(entry, listing)}
      authorAvatar={listing && listingAuthorAvatar(listing)}
      error={copy.error}
      testID={`plugin-row-${entry.id}`}
    >
      <Switch
        value={plugin.enabled}
        onValueChange={toggle}
        disabled={run.progress !== null || !copy.host.canManage || copy.host.state !== "ready"}
        accessibilityLabel={`${row.name}: ${t(
          plugin.enabled ? "settings.plugins.actions.disable" : "settings.plugins.actions.enable",
        )}`}
      />
    </PluginRow>
  );
}

function useExceptionNotes(entry: PluginAcrossHosts): PluginRowNote[] {
  const { t } = useTranslation();
  const where = useWhere();
  const { failed, disabled, disabledEverywhere } = pluginExceptions(entry);
  const notes: PluginRowNote[] = [];
  if (disabledEverywhere)
    notes.push({ text: t("settings.plugins.gallery.hosts.disabled"), tone: "muted" });
  else if (disabled.length > 0)
    notes.push({
      text: t("settings.plugins.gallery.hosts.disabledOn", { where: where(disabled) }),
      tone: "muted",
    });
  if (failed.length > 0)
    notes.push({
      text: t("settings.plugins.gallery.hosts.failedOn", { where: where(failed) }),
      tone: "danger",
    });
  return notes;
}

/** A plugin across every host: the hosts it is on, and the ones where it is disabled or failed. */
function InstalledEverywhereRow({
  onInstall,
  ...props
}: EntryRowProps & {
  onInstall(entry: PluginAcrossHosts, hosts: readonly PluginHost[]): void;
}) {
  const { i18n } = useTranslation();
  const compact = useIsCompactFormFactor();
  const { gallery, entry, listing } = props;
  const row = useEntryRow(props);
  const subjects = { listingId: entry.listingId, pluginId: entry.id };
  const { progress, installError } = usePluginActivity(gallery, subjects, entry);
  const notes = useExceptionNotes(entry);
  const install = useCallback(
    (hosts: readonly PluginHost[]) => onInstall(entry, hosts),
    [entry, onInstall],
  );
  const required = entry.copies.every((copy) => copy.plugin.required === true);
  const badge = useMemo(() => <PluginBadges required={required} />, [required]);
  // A phone row has room for the author or what needs attention, not both.
  const attention = compact && notes.length > 0;
  let meta: string | undefined = installedMeta(entry, listing);
  if (attention) meta = undefined;
  else if (compact && listing) meta = listingAuthor(listing);
  return (
    <PluginRow
      {...row}
      badge={badge}
      description={installedPluginDescription(entry.plugin, listing, i18n.language)}
      meta={meta}
      notes={notes}
      authorAvatar={listing && !attention ? listingAuthorAvatar(listing) : undefined}
      error={progress ? undefined : installError}
      chevron={!compact}
      testID={`plugin-row-${entry.id}`}
    >
      <PluginHostMenu gallery={gallery} entry={entry} name={row.name} onInstall={install} />
    </PluginRow>
  );
}

/** What a section can do to all its rows. Its label ends on the card's edge, like the offline note. */
function SectionAction({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress(): void;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onPress={onPress}
      disabled={disabled}
      style={styles.sectionAction}
    >
      {label}
    </Button>
  );
}

export function InstalledTab({
  gallery,
  plugins: pluginsProp,
  directory,
  query,
  onBrowse,
  onInstall,
}: {
  gallery: PluginGallery;
  /** Displayed plugins, including cached entries from offline hosts. */
  plugins?: readonly PluginAcrossHosts[];
  /** For icons and authors, which show once it loads. */
  directory: MergedPluginDirectory;
  query: string;
  /** Absent when no host can install from the directory. */
  onBrowse?(): void;
  /** Asks before installing. */
  onInstall(target: InstallTarget): void;
}) {
  const { t, i18n } = useTranslation();
  const { commands, hosts } = gallery;
  const plugins = pluginsProp ?? gallery.plugins;
  const single = hosts.length === 1;
  const normalizedQuery = query.trim().toLowerCase();
  const rows = plugins.map((entry) => ({ entry, ...listingOf(entry, directory) }));
  const updates = rows.filter(({ entry }) => entry.outdated.length > 0);
  const readyOutdated = useMemo(
    () => plugins.flatMap((entry) => entry.outdated.filter((copy) => copy.host.state === "ready")),
    [plugins],
  );
  const shown = rows.filter(({ entry, listing }) =>
    matchesInstalledQuery(entry.plugin, listing, i18n.language, normalizedQuery),
  );

  const updateAll = useCallback(() => commands.update(readyOutdated), [commands, readyOutdated]);
  const install = useCallback(
    (entry: PluginAcrossHosts, targets: readonly PluginHost[]) => {
      const plugin = installedPluginChoice(entry, listingOf(entry, directory), i18n.language);
      const serverIds = targets.map((target) => target.serverId);
      if (plugin) onInstall({ kind: "plugin", plugin, serverIds });
    },
    [directory, i18n.language, onInstall],
  );
  const updatesTrailing = useMemo(
    () =>
      updates.length > 1 ? (
        <SectionAction
          label={t("settings.plugins.gallery.actions.updateAll")}
          onPress={updateAll}
          disabled={readyOutdated.length === 0}
        />
      ) : undefined,
    [readyOutdated.length, t, updateAll, updates.length],
  );
  const offline = useMemo(
    () => (single ? undefined : <OfflineHosts hosts={hosts} />),
    [hosts, single],
  );
  return (
    <>
      {updates.length > 0 && !normalizedQuery ? (
        <SettingsSection
          title={t("settings.plugins.gallery.sections.updates")}
          trailing={updatesTrailing}
          testID="plugin-updates"
        >
          <SettingsCard>
            {updates.map(({ entry, listing }) => (
              <UpdateRow
                key={entry.id}
                gallery={gallery}
                entry={entry}
                listing={listing}
                directory={directory}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t("settings.plugins.gallery.sections.installed")} trailing={offline}>
        <SettingsCard testID="plugin-installed-list">
          {shown.length > 0 ? (
            shown.map(({ entry, listing }) => {
              const row = { gallery, entry, listing, directory };
              return single ? (
                <InstalledRow key={entry.id} {...row} copy={entry.copies[0]!} />
              ) : (
                <InstalledEverywhereRow key={entry.id} {...row} onInstall={install} />
              );
            })
          ) : (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>
                {normalizedQuery
                  ? t("settings.plugins.gallery.empty.noMatches")
                  : t("settings.plugins.states.empty")}
              </Text>
              {normalizedQuery || !onBrowse ? null : (
                <Button variant="outline" onPress={onBrowse}>
                  {t("settings.plugins.gallery.actions.browse")}
                </Button>
              )}
            </View>
          )}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  empty: { padding: theme.spacing[6], alignItems: "center", gap: theme.spacing[3] },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  // Only the label shows, so the padding and border around it hang past the card's edge.
  sectionAction: { marginRight: -(theme.spacing[3] + 1) },
}));
