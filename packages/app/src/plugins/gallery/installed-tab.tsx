import { usePluginInstallations } from "@/plugins/registry";
import { PluginInstallationProvider } from "@/plugins/installation-provider";
import { SurfaceErrorBoundary } from "@/plugins/surface-error-boundary";
import type { InstalledPlugin } from "@/plugins/types";
import { router } from "expo-router";
import { useCallback, useEffect, useState, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { formatPluginInstallation } from "@getpaseo/protocol/plugin-source-reference";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { SettingsCard, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { useChangeLabel, usePluginActivity, useWhere } from "./host-copy";
import { PluginHostMenu } from "./host-menu";
import { OfflineHosts } from "./host-states";
import { installedPluginChoice, type InstallTarget } from "./install-target";
import {
  installedVersion,
  listingAuthor,
  listingAuthorAvatar,
  listingText,
  matchesListingText,
  shortRevision,
  updateVersion,
} from "./listing";
import { PluginActionsMenu } from "./menus";
import type { PluginChange } from "./operations";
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
  if (listing && matchesListingText(listing, language, normalized)) {
    return true;
  }
  return [plugin.id, plugin.name, plugin.description].some((field) =>
    field?.toLowerCase().includes(normalized),
  );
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

function renderNoIndicator() {
  return null;
}
function UpdateIndicator({
  plugin,
  report,
}: {
  plugin: InstalledPlugin;
  report: (plugin: InstalledPlugin, value: boolean) => void;
}) {
  const Indicator = plugin.updateIndicators[0];
  const onChange = useCallback((value: boolean) => report(plugin, value), [plugin, report]);
  useEffect(() => () => report(plugin, false), [plugin, report]);
  if (!Indicator) return null;
  return (
    <PluginInstallationProvider plugin={plugin}>
      <SurfaceErrorBoundary
        installation={plugin}
        Surface={Indicator}
        renderError={renderNoIndicator}
      >
        <Indicator hostId={plugin.serverId} onChange={onChange} />
      </SurfaceErrorBoundary>
    </PluginInstallationProvider>
  );
}
function useEntryRow({ entry, listing, directory }: EntryRowProps) {
  const name = pluginDisplayName(entry.plugin);
  const { t } = useTranslation();
  const installations = usePluginInstallations(entry.id);
  const [updates, setUpdates] = useState<ReadonlySet<InstalledPlugin>>(() => new Set());
  const report = useCallback(
    (plugin: InstalledPlugin, value: boolean) =>
      setUpdates((previous) => {
        if (previous.has(plugin) === value) return previous;
        const next = new Set(previous);
        if (value) next.add(plugin);
        else next.delete(plugin);
        return next;
      }),
    [],
  );
  const active = installations.filter(
    (plugin) =>
      plugin.updateIndicators.length > 0 &&
      entry.copies.some(
        (copy) => copy.host.serverId === plugin.serverId && copy.plugin.status === "running",
      ),
  );
  const available = active.some((plugin) => updates.has(plugin));
  const indicator =
    active.length > 0 ? (
      <>
        {active.map((plugin) => (
          <UpdateIndicator key={plugin.serverId} plugin={plugin} report={report} />
        ))}
        {available ? (
          <View testID={`plugin-update-indicator-${entry.id}`} style={styles.updateDot} />
        ) : null}
      </>
    ) : null;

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
    indicator,
    accessibilityLabel: available ? `${name}, ${t("settings.host.skills.updateAvailable")}` : name,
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
  const { indicator, ...row } = useEntryRow(props);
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
      badge={indicator}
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

/** What is unusual about the plugin, beside its name. The negative margin keeps the row's height. */
function PluginBadges({
  off,
  copy,
  required,
}: {
  off: boolean;
  copy?: HostCopy;
  required: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const failed = copy?.error !== undefined;
  const blocked = copy?.blocked === true;
  const unremarkable = !off && !required && !failed && !blocked;
  if (unremarkable) return null;
  return (
    <View style={styles.badges}>
      {off ? (
        <StatusBadge label={t("settings.plugins.status.disabled")} variant="muted" size="xs" />
      ) : null}
      {required ? (
        <StatusBadge label={t("settings.plugins.status.required")} variant="muted" size="xs" />
      ) : null}
      {failed ? (
        <StatusBadge label={t("settings.plugins.status.failed")} variant="error" size="xs" />
      ) : null}
      {blocked ? (
        <StatusBadge
          label={t("settings.plugins.clientExecution.blockedBadge")}
          variant="warning"
          size="xs"
        />
      ) : null}
    </View>
  );
}

/** A plugin on the only host: its actions, and any trouble as a badge and the error. */
function InstalledRow({ copy, ...props }: EntryRowProps & { copy: HostCopy }) {
  const { i18n } = useTranslation();
  const compact = useIsCompactFormFactor();
  const changeLabel = useChangeLabel();
  const { gallery, entry, listing } = props;
  const { commands } = gallery;
  const { host, plugin } = copy;
  const { indicator, ...row } = useEntryRow(props);
  const { run } = usePluginActivity(gallery, { pluginId: entry.id }, entry);
  const pendingAction = run.progress?.kind;
  // Installs and updates show on the button that starts them, in Updates.
  const change =
    pendingAction === "install" || pendingAction === "update" ? undefined : pendingAction;
  const notes: PluginRowNote[] = [];
  if (change) notes.push({ text: changeLabel(change), tone: "muted" });
  const onChange = useCallback(
    (next: PluginChange) => commands.change(next, [copy]),
    [commands, copy],
  );
  const onRemove = useCallback(() => void commands.remove([copy]), [commands, copy]);
  const off = !plugin.enabled;
  const badge = useMemo(
    () => <PluginBadges off={off} copy={copy} required={plugin.required === true} />,
    [copy, off, plugin.required],
  );
  // A phone row cannot fit a folder path and what is happening to the plugin.
  const noRoomForPath = compact && change !== undefined && !listing;
  let meta: string | undefined;
  if (!noRoomForPath) meta = installedMeta(entry, listing);
  return (
    <PluginRow
      {...row}
      off={off}
      badge={
        indicator ? (
          <>
            {indicator}
            {badge}
          </>
        ) : (
          badge
        )
      }
      description={installedPluginDescription(plugin, listing, i18n.language)}
      meta={meta}
      notes={notes}
      authorAvatar={listing && listingAuthorAvatar(listing)}
      // The error is about the run being replaced, so the change takes its line.
      error={change ? undefined : copy.error}
      testID={`plugin-row-${entry.id}`}
    >
      <PluginActionsMenu
        serverId={host.serverId}
        plugin={plugin}
        canManage={host.canManage}
        listing={listing}
        repositoryUrl={listing?.repository.url}
        pendingAction={pendingAction}
        pending={change !== undefined}
        onChange={onChange}
        onRemove={onRemove}
        togglesPlugin
      />
    </PluginRow>
  );
}

function useExceptionNotes(entry: PluginAcrossHosts): PluginRowNote[] {
  const { t } = useTranslation();
  const where = useWhere();
  const { failed, disabled, disabledEverywhere } = pluginExceptions(entry);
  const notes: PluginRowNote[] = [];
  // Disabled everywhere is the row's badge, not a note about particular hosts.
  if (!disabledEverywhere && disabled.length > 0)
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
  const { indicator, ...row } = useEntryRow(props);
  const subjects = { listingId: entry.listingId, pluginId: entry.id };
  const { progress, installError } = usePluginActivity(gallery, subjects, entry);
  const notes = useExceptionNotes(entry);
  const install = useCallback(
    (hosts: readonly PluginHost[]) => onInstall(entry, hosts),
    [entry, onInstall],
  );
  const required = entry.copies.every((copy) => copy.plugin.required === true);
  const off = pluginExceptions(entry).disabledEverywhere;
  const badge = useMemo(() => <PluginBadges off={off} required={required} />, [off, required]);
  // A phone row has room for the author or what needs attention, not both.
  const attention = compact && notes.length > 0;
  let meta: string | undefined = installedMeta(entry, listing);
  if (attention) meta = undefined;
  else if (compact && listing) meta = listingAuthor(listing);
  return (
    <PluginRow
      {...row}
      off={off}
      badge={
        indicator ? (
          <>
            {indicator}
            {badge}
          </>
        ) : (
          badge
        )
      }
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
function SectionAction({ label, onPress }: { label: string; onPress(): void }) {
  return (
    <Button variant="ghost" size="sm" onPress={onPress} style={styles.sectionAction}>
      {label}
    </Button>
  );
}

export function InstalledTab({
  gallery,
  directory,
  query,
  onBrowse,
  onInstall,
}: {
  gallery: PluginGallery;
  /** For icons and authors, which show once it loads. */
  directory: MergedPluginDirectory;
  query: string;
  /** Absent when no host can install from the directory. */
  onBrowse?(): void;
  /** Asks before installing. */
  onInstall(target: InstallTarget): void;
}) {
  const { t, i18n } = useTranslation();
  const { commands, hosts, plugins } = gallery;
  const single = hosts.length === 1;
  const normalizedQuery = query.trim().toLowerCase();
  const rows = plugins.map((entry) => ({ entry, ...listingOf(entry, directory) }));
  const updates = rows.filter(({ entry }) => entry.outdated.length > 0);
  const shown = rows.filter(({ entry, listing }) =>
    matchesInstalledQuery(entry.plugin, listing, i18n.language, normalizedQuery),
  );

  const updateAll = useCallback(
    () => commands.update(plugins.flatMap((entry) => entry.outdated)),
    [commands, plugins],
  );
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
        />
      ) : undefined,
    [t, updateAll, updates.length],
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
  badges: { flexDirection: "row", gap: theme.spacing[2], marginVertical: -theme.spacing[1] },
  updateDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.statusDanger },
  empty: { padding: theme.spacing[6], alignItems: "center", gap: theme.spacing[3] },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  // Only the label shows, so the padding and border around it hang past the card's edge.
  sectionAction: { marginRight: -(theme.spacing[3] + 1) },
}));
