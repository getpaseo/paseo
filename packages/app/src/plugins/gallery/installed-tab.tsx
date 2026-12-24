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
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { usePluginActivity, useWhere } from "./host-copy";
import { PluginHostMenu } from "./host-menu";
import { installedPluginChoice, type InstallTarget } from "./install-target";
import {
  installedVersion,
  listingAuthor,
  listingAuthorAvatar,
  listingText,
  shortRevision,
} from "./listing";
import {
  pluginExceptions,
  pluginsAcrossHosts,
  pluginsOnOtherHosts,
  type HostCopy,
  type PluginAcrossHosts,
  type PluginHost,
} from "./plugin-hosts";
import { PluginRow, type PluginRowNote } from "./plugin-row";
import { buildPluginListingRoute, buildPluginPageRoute } from "./routes";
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
  onPrepareOpen(listingId: string | undefined): void;
}

/** What every row for an installed plugin shows and opens: its page on the first host it is on. */
function useEntryRow({ entry, listing, onPrepareOpen }: EntryRowProps) {
  const name = pluginDisplayName(entry.plugin);
  const { serverId } = entry.copies[0]!.host;
  const open = useCallback(
    () => router.push(buildPluginPageRoute(serverId, entry.id)),
    [entry.id, serverId],
  );
  const prepare = useCallback(
    () => onPrepareOpen(entry.listingId),
    [entry.listingId, onPrepareOpen],
  );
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

function updateTarget({ update }: HostCopy): string | undefined {
  const target = update?.target;
  return target?.kind === "npm" ? target.version : target?.commit.slice(0, 7);
}

/** "1.1.0 → 1.2.0 · mac-mini": the versions where the hosts agree, and where the update goes. */
function useUpdateMeta(gallery: PluginGallery, copies: readonly HostCopy[]) {
  const { t } = useTranslation();
  const from = shared(copies, ({ update }) => shortRevision(update?.current?.currentRevision));
  const to = shared(copies, updateTarget);
  const parts = [from && to ? `${from} → ${to}` : to];
  if (gallery.scope.kind === "all")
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
  const update = useCallback(() => commands.update(entry.outdated), [commands, entry]);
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
      <Button variant="outline" onPress={update} loading={progress !== undefined}>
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

/** A plugin on the one host shown: its switch, and any trouble as a badge and the error. */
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
        disabled={run.progress !== null || !copy.host.canManage}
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
  const { failed, off, offEverywhere } = pluginExceptions(entry);
  const notes: PluginRowNote[] = [];
  if (offEverywhere) notes.push({ text: t("settings.plugins.gallery.hosts.off"), tone: "muted" });
  else if (off.length > 0)
    notes.push({
      text: t("settings.plugins.gallery.hosts.offOn", { where: where(off) }),
      tone: "muted",
    });
  if (failed.length > 0)
    notes.push({
      text: t("settings.plugins.gallery.hosts.failedOn", { where: where(failed) }),
      tone: "danger",
    });
  return notes;
}

/** A plugin across every host: the hosts it is on, and the ones where it is off or failed. */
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

/** A plugin the shown host lacks. It opens the listing, where the host filter still applies. */
function OtherHostRow({
  onInstall,
  ...props
}: EntryRowProps & {
  onInstall(entry: PluginAcrossHosts): void;
}) {
  const { t, i18n } = useTranslation();
  const { gallery, entry, listing } = props;
  const row = useEntryRow(props);
  const subjects = { listingId: entry.listingId, pluginId: entry.id };
  const { progress, installError } = usePluginActivity(gallery, subjects, undefined);
  const { listingId } = entry;
  const openListing = useCallback(() => {
    if (listingId) router.push(buildPluginListingRoute(listingId));
  }, [listingId]);
  const install = useCallback(() => onInstall(entry), [entry, onInstall]);
  const hostLabels = entry.copies.map((copy) => copy.host.label).join(", ");
  const label = installError
    ? t("settings.plugins.gallery.actions.retry")
    : t("settings.plugins.gallery.actions.install");
  return (
    <PluginRow
      {...row}
      onPress={listingId ? openListing : row.onPress}
      description={installedPluginDescription(entry.plugin, listing, i18n.language)}
      meta={listing ? `${listingAuthor(listing)} · ${hostLabels}` : hostLabels}
      authorAvatar={listing && listingAuthorAvatar(listing)}
      error={progress ? undefined : installError}
      testID={`plugin-other-host-${entry.id}`}
    >
      <Button
        variant="outline"
        onPress={install}
        loading={progress !== undefined}
        accessibilityLabel={`${progress ?? label} ${row.name}`}
      >
        {progress ?? label}
      </Button>
    </PluginRow>
  );
}

/** What a section can do to all its rows. Its label ends on the card's edge, like the offline note. */
function SectionAction({
  label,
  onPress,
  testID,
}: {
  label: string;
  onPress(): void;
  testID?: string;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onPress={onPress}
      style={styles.sectionAction}
      testID={testID}
    >
      {label}
    </Button>
  );
}

/** Which hosts are missing from the list, since it only covers the ones that are connected. */
function OfflineHosts({ hosts }: { hosts: readonly PluginHost[] }) {
  const { t } = useTranslation();
  const [first] = hosts;
  if (!first) return null;
  return (
    <View style={styles.offline} testID="plugin-hosts-offline">
      {hosts.length === 1 ? <HostStatusIcon serverId={first.serverId} /> : null}
      <Text style={styles.offlineText} numberOfLines={1}>
        {hosts.length === 1
          ? t("settings.plugins.gallery.hosts.isOffline", { host: first.label })
          : t("settings.plugins.gallery.hosts.manyOffline", { count: hosts.length })}
      </Text>
    </View>
  );
}

export function InstalledTab({
  gallery,
  directory,
  query,
  onBrowse,
  onInstall,
  onPrepareOpen,
}: {
  gallery: PluginGallery;
  /** One host's directory by listing ID, for icons and authors. Empty until it loads. */
  directory: { serverId: string; listings: ReadonlyMap<string, PluginListing> };
  query: string;
  /** Absent when no shown host can install from the directory. */
  onBrowse?(): void;
  /** Asks before installing. */
  onInstall(target: InstallTarget): void;
  onPrepareOpen(listingId: string | undefined): void;
}) {
  const { t, i18n } = useTranslation();
  const { commands, hosts, plugins, scope } = gallery;
  const host = scope.kind === "host" ? scope.host : null;
  const normalizedQuery = query.trim().toLowerCase();
  const listingOf = useCallback(
    (entry: PluginAcrossHosts) =>
      entry.listingId ? directory.listings.get(entry.listingId) : undefined,
    [directory],
  );
  const matching = useCallback(
    (entries: readonly PluginAcrossHosts[]) =>
      entries.filter((entry) =>
        matchesInstalledQuery(entry.plugin, listingOf(entry), i18n.language, normalizedQuery),
      ),
    [i18n.language, listingOf, normalizedQuery],
  );
  const installed = host ? pluginsAcrossHosts([host]) : plugins;
  const updates = installed.filter((entry) => entry.outdated.length > 0);
  const shown = matching(installed);
  const missing = useMemo(
    () => (host ? matching(pluginsOnOtherHosts(plugins, host)) : []),
    [host, matching, plugins],
  );

  const updateAll = useCallback(
    () => commands.update(updates.flatMap((entry) => entry.outdated)),
    [commands, updates],
  );
  const install = useCallback(
    (entries: readonly PluginAcrossHosts[], targets: readonly PluginHost[]) => {
      const choices = entries.flatMap(
        (entry) =>
          installedPluginChoice(
            entry,
            { serverId: directory.serverId, listing: listingOf(entry) },
            i18n.language,
          ) ?? [],
      );
      const serverIds = targets.map((target) => target.serverId);
      onInstall({ kind: "plugins", plugins: choices, serverIds });
    },
    [directory.serverId, i18n.language, listingOf, onInstall],
  );
  const installOn = useCallback(
    (entry: PluginAcrossHosts, targets: readonly PluginHost[]) => install([entry], targets),
    [install],
  );
  const installHere = useCallback(
    (entry: PluginAcrossHosts) => install([entry], host ? [host] : []),
    [host, install],
  );
  const installAll = useCallback(
    () => install(missing, host ? [host] : []),
    [host, install, missing],
  );
  const updatesTrailing = useMemo(
    () =>
      updates.length > 1 ? (
        <SectionAction
          label={t("settings.plugins.gallery.actions.updateAll")}
          onPress={updateAll}
        />
      ) : undefined,
    [t, updateAll, updates.length],
  );
  const missingTrailing = useMemo(
    () =>
      missing.length > 1 ? (
        <SectionAction
          label={t("settings.plugins.gallery.hosts.installAll")}
          onPress={installAll}
          testID="plugin-install-all"
        />
      ) : undefined,
    [installAll, missing.length, t],
  );
  const offline = useMemo(
    () =>
      host ? undefined : <OfflineHosts hosts={hosts.filter((item) => item.state === "offline")} />,
    [host, hosts],
  );

  function rowProps(entry: PluginAcrossHosts) {
    return { gallery, entry, listing: listingOf(entry), onPrepareOpen };
  }
  const rows = shown.map((entry) =>
    host ? (
      <InstalledRow key={entry.id} {...rowProps(entry)} copy={entry.copies[0]!} />
    ) : (
      <InstalledEverywhereRow key={entry.id} {...rowProps(entry)} onInstall={installOn} />
    ),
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
            {updates.map((entry) => (
              <UpdateRow key={entry.id} {...rowProps(entry)} />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t("settings.plugins.gallery.sections.installed")} trailing={offline}>
        <SettingsCard testID="plugin-installed-list">
          {rows.length > 0 ? (
            rows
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
      {missing.length > 0 ? (
        <SettingsSection
          title={t("settings.plugins.gallery.hosts.other")}
          trailing={missingTrailing}
          testID="plugin-other-hosts"
        >
          <SettingsCard>
            {missing.map((entry) => (
              <OtherHostRow key={entry.id} {...rowProps(entry)} onInstall={installHere} />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  empty: { padding: theme.spacing[6], alignItems: "center", gap: theme.spacing[3] },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  // Only the label shows, so the padding and border around it hang past the card's edge.
  sectionAction: { marginRight: -(theme.spacing[3] + 1) },
  offline: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: theme.spacing[1.5] },
  offlineText: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
