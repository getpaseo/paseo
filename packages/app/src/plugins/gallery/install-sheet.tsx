import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CheckboxRow } from "@/components/ui/checkbox";
import { createCardRowGeometry } from "@/components/ui/control-geometry";
import { ExternalLink } from "@/components/ui/external-link";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { useWhere } from "./host-copy";
import {
  listingInstallChoice,
  matchListing,
  type InstallChoice,
  type InstallTarget,
  type ListingMatch,
} from "./install-target";
import { failuresIn, getPluginRun } from "./operations";
import {
  defaultInstallHosts,
  describeHostFailures,
  installHostState,
  type InstallHostState,
  type PluginHost,
} from "./plugin-hosts";
import { useListingOnHosts } from "./queries";
import { createSourceInstall } from "./source-install";
import type { PluginGallery } from "./use-plugin-gallery";

const PLUGIN_SOURCE_DOCS_URL = "https://paseo.sh/docs/plugins/reference#plugin-sources";
// Any host that installs from sources can take the one being typed.
const TYPED_SOURCE = { source: "typed", subject: undefined, listingId: undefined };

/** One plugin's facts, or the list when several install together. */
function PluginFacts({ plugins }: { plugins: readonly InstallChoice[] }) {
  const { t } = useTranslation();
  const [only] = plugins;
  if (plugins.length > 1 || !only)
    return (
      <SettingsCard>
        {plugins.map((plugin) => (
          <SettingsRow key={plugin.subject} label={plugin.name}>
            <Text style={styles.value} numberOfLines={1}>
              {plugin.author ?? plugin.sourceLabel}
            </Text>
          </SettingsRow>
        ))}
      </SettingsCard>
    );
  return (
    <SettingsCard>
      {only.author ? (
        <SettingsRow label={t("settings.plugins.gallery.install.author")}>
          <Text style={styles.value}>{only.author}</Text>
        </SettingsRow>
      ) : null}
      <SettingsRow label={t("settings.plugins.gallery.install.source")}>
        <Text style={styles.value} numberOfLines={1}>
          {only.sourceLabel}
        </Text>
      </SettingsRow>
      {only.version ? (
        <SettingsRow label={t("settings.plugins.gallery.install.version")}>
          <Text style={styles.value}>{only.version}</Text>
        </SettingsRow>
      ) : null}
    </SettingsCard>
  );
}

type HostChoiceState = InstallHostState | ListingMatch;

/** It can be picked. A host whose directory is still being read can be too, but not confirmed. */
function isOffered(state: HostChoiceState): boolean {
  return state === "available" || state === "same" || state === "checking";
}

function useUnavailableReason() {
  const { t } = useTranslation();
  return (state: HostChoiceState): string | undefined => {
    switch (state) {
      case "installed":
        return t("settings.plugins.gallery.actions.installed");
      case "offline":
        return t("settings.plugins.gallery.hosts.offline");
      case "unsupported":
        return t("settings.plugins.gallery.hosts.updateHost");
      case "differs":
        return t("settings.plugins.gallery.hosts.listingDiffers");
      case "missing":
        return t("settings.plugins.gallery.hosts.listingMissing");
      default:
        return undefined;
    }
  };
}

function HostChoice({
  host,
  state,
  selected,
  disabled,
  onToggle,
}: {
  host: PluginHost;
  state: HostChoiceState;
  selected: boolean;
  disabled: boolean;
  onToggle(serverId: string): void;
}) {
  const reasonFor = useUnavailableReason();
  const toggle = useCallback(() => onToggle(host.serverId), [host.serverId, onToggle]);
  const testID = `plugin-install-host-${host.serverId}`;
  if (isOffered(state))
    return (
      <CheckboxRow
        checked={selected}
        onToggle={toggle}
        disabled={disabled}
        boxPosition="trailing"
        accessibilityLabel={host.label}
        style={styles.host}
        testID={testID}
      >
        <HostStatusIcon serverId={host.serverId} backdrop="surface1" />
        <Text style={styles.hostName} numberOfLines={1}>
          {host.label}
        </Text>
      </CheckboxRow>
    );
  return (
    <View style={styles.host} testID={testID} aria-disabled>
      <HostStatusIcon serverId={host.serverId} backdrop="surface1" />
      <Text style={styles.hostNameMuted} numberOfLines={1}>
        {host.label}
      </Text>
      <Text style={styles.value}>{reasonFor(state)}</Text>
    </View>
  );
}

/** The hosts the sheet starts with and offers, for the plugin it installs. */
function useInstallHosts(gallery: PluginGallery, target: InstallTarget) {
  const { hosts, plugins: installed, scope } = gallery;
  const plugins = target.kind === "plugins" ? target.plugins : [];
  const installable = plugins[0] ?? TYPED_SOURCE;
  const single = plugins.length === 1 ? plugins[0] : undefined;
  const entry =
    single && installed.find(({ id, listingId }) => [id, listingId].includes(single.subject));
  const [chosen, setChosen] = useState<readonly string[]>(
    () =>
      (target.kind === "plugins" && target.serverIds) ||
      defaultInstallHosts({
        hosts,
        scope,
        installable,
        entry,
        failedOn: failuresIn(getPluginRun(installable.subject), "install").map(
          ({ serverId }) => serverId,
        ),
      }),
  );
  const toggle = useCallback(
    (serverId: string) =>
      setChosen((current) =>
        current.includes(serverId)
          ? current.filter((id) => id !== serverId)
          : [...current, serverId],
      ),
    [],
  );
  const states = hosts.map((host) => installHostState(host, installable, entry));
  // The host the listing was read from needs no check, so one host never waits for any.
  const toCheck = hosts.filter(
    (host, index) => states[index] === "available" && host.serverId !== single?.listing?.serverId,
  );
  const answers = useListingOnHosts(single?.listingId, toCheck.map((host) => host.serverId));
  const { listing, matches } = matchListing(single?.listing, answers);
  const choices = hosts.map((host, index): { host: PluginHost; state: HostChoiceState } => {
    const match = single?.listingId ? matches.get(host.serverId) : undefined;
    return { host, state: match ?? states[index]! };
  });
  // A host can go offline, or get the plugin from elsewhere, while the sheet is open.
  const selected = choices.filter(
    ({ host, state }) => isOffered(state) && chosen.includes(host.serverId),
  );
  return {
    choices,
    selected: selected.map(({ host }) => host),
    checking: selected.some(({ state }) => state === "checking"),
    listing,
    setChosen,
    toggle,
  };
}

function useInstallTitle(target: InstallTarget): string {
  const { t } = useTranslation();
  if (target.kind === "source") return t("settings.plugins.gallery.install.sourceTitle");
  const [first] = target.plugins;
  if (target.plugins.length === 1 && first)
    return t("settings.plugins.gallery.install.title", { name: first.name });
  return t("settings.plugins.gallery.hosts.installTitleMany", { count: target.plugins.length });
}

/** The plugins as the sheet confirms them, with the facts of a listing found after it opened. */
function useConfirmedPlugins(
  target: InstallTarget,
  listing: InstallChoice["listing"],
): readonly InstallChoice[] {
  const { i18n } = useTranslation();
  return useMemo(() => {
    if (target.kind === "source") return [];
    const [first] = target.plugins;
    if (target.plugins.length > 1 || !first || first.listing || !listing) return target.plugins;
    return [
      listingInstallChoice({ serverId: listing.serverId, listing: listing.value }, i18n.language),
    ];
  }, [i18n.language, listing, target]);
}

/** Where the code will run, and that nothing contains it there. */
function InstallWarning({ hosts }: { hosts: readonly PluginHost[] }) {
  const { t } = useTranslation();
  const where = useWhere();
  const turnsOn = hosts.some((host) => host.pluginsEnabled === false);
  return (
    <Alert
      size="sm"
      variant="warning"
      title={
        hosts.length > 0
          ? t("settings.plugins.gallery.hosts.warning", { where: where(hosts) })
          : t("settings.plugins.gallery.hosts.chooseHost")
      }
      description={
        turnsOn
          ? t("settings.plugins.gallery.install.turnsOn")
          : t("settings.plugins.gallery.install.warningDescription")
      }
    />
  );
}

/**
 * Every install is confirmed here: who made the plugin, where its code comes from, the hosts it
 * goes to, and that it runs unsandboxed on them. A known plugin closes the sheet and reports on its
 * row. A typed source has no row, so the sheet stays open until every host has it.
 */
export function InstallPluginSheet({
  gallery,
  target,
  onClose,
}: {
  gallery: PluginGallery;
  target: InstallTarget;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const where = useWhere();
  const { commands, hosts, shown } = gallery;
  const { choices, selected, checking, listing, setChosen, toggle } = useInstallHosts(
    gallery,
    target,
  );
  const plugins = useConfirmedPlugins(target, listing);
  const [source, setSource] = useState("");
  const [sourceInstall] = useState(createSourceInstall);
  const { running, failures } = useSyncExternalStore(
    sourceInstall.subscribe,
    sourceInstall.getState,
    sourceInstall.getState,
  );

  const confirm = useCallback(async () => {
    const targets = selected.map(({ serverId, pluginsEnabled }) => ({
      serverId,
      enablePlugins: pluginsEnabled === false,
    }));
    if (target.kind === "plugins") {
      void commands.install(target.plugins, targets);
      onClose();
      return;
    }
    const retry = await sourceInstall.start(commands, source.trim(), targets);
    if (retry === null) return;
    if (retry.length === 0) onClose();
    else setChosen(retry);
  }, [commands, onClose, selected, setChosen, source, sourceInstall, target]);

  const title = useInstallTitle(target);
  const header = useMemo<SheetHeader>(() => ({ title }), [title]);

  const picksHosts = hosts.length > 1 && plugins.length <= 1;
  let confirmLabel = t("settings.plugins.gallery.actions.install");
  if (running) confirmLabel = t("settings.plugins.gallery.actions.installing");
  else if (hosts.length > 1 && selected.length > 0)
    confirmLabel = t("settings.plugins.gallery.hosts.installOn", { where: where(selected) });
  const canInstall =
    selected.length > 0 &&
    !checking &&
    // Until a host's settings are read, the sheet cannot say whether installing turns plugins on.
    selected.every((host) => host.pluginsEnabled !== undefined) &&
    (target.kind === "plugins" || source.trim().length > 0);
  const footer = useMemo(
    () => (
      <View style={styles.actions}>
        <Button variant="secondary" onPress={onClose}>
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant="default"
          onPress={confirm}
          disabled={!canInstall}
          loading={running}
          testID="plugin-install-confirm"
        >
          {confirmLabel}
        </Button>
      </View>
    ),
    [canInstall, confirm, confirmLabel, onClose, running, t],
  );
  const docsLink = useMemo(
    () => <ExternalLink href={PLUGIN_SOURCE_DOCS_URL} label={t("settings.plugins.docs")} />,
    [t],
  );
  const reviewNotes = plugins.reduce((count, plugin) => count + plugin.reviewNotes, 0);

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      footer={footer}
      desktopMaxWidth={480}
      testID="plugin-install-sheet"
    >
      <View style={styles.body}>
        {target.kind === "plugins" ? (
          <PluginFacts plugins={plugins} />
        ) : (
          <Field label={t("settings.plugins.sourceLabel")} trailing={docsLink}>
            <FormTextInput
              initialValue=""
              onChangeText={setSource}
              placeholder={t("settings.plugins.sourcePlaceholder")}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              editable={!running}
              accessibilityLabel={t("settings.plugins.sourceLabel")}
              testID="plugin-source-input"
            />
          </Field>
        )}
        {picksHosts ? (
          <SettingsSection title={t("settings.plugins.gallery.hosts.installLabel")} flush>
            <SettingsCard testID="plugin-install-hosts">
              {choices.map(({ host, state }) => (
                <HostChoice
                  key={host.serverId}
                  host={host}
                  state={state}
                  selected={selected.includes(host)}
                  disabled={running}
                  onToggle={toggle}
                />
              ))}
            </SettingsCard>
          </SettingsSection>
        ) : null}
        {reviewNotes > 0 ? (
          <Alert
            size="sm"
            variant="warning"
            title={t("settings.plugins.gallery.install.reviewNotesWarning", {
              count: reviewNotes,
            })}
          />
        ) : null}
        <InstallWarning hosts={picksHosts ? selected : shown} />
        {failures.length > 0 && !running ? (
          <Alert size="sm" variant="error" title={describeHostFailures(failures, hosts)} />
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
  value: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base, maxWidth: 260 },
  actions: { flex: 1, flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
  host: {
    ...createCardRowGeometry(theme),
    justifyContent: "flex-start",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[3],
  },
  hostName: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
  hostNameMuted: { flex: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
