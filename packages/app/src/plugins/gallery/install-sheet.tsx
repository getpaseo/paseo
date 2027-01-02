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
  confirmChoice,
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
import { useFreshListings } from "./queries";
import { createSourceInstall } from "./source-install";
import type { PluginGallery } from "./use-plugin-gallery";

const PLUGIN_SOURCE_DOCS_URL = "https://paseo.sh/docs/plugins/reference#plugin-sources";
// Any host that installs from sources can take the one being typed.
const TYPED_SOURCE = { source: "typed", subject: undefined, listingId: undefined };

function PluginFacts({ plugin }: { plugin: InstallChoice }) {
  const { t } = useTranslation();
  return (
    <SettingsCard>
      {plugin.author ? (
        <SettingsRow label={t("settings.plugins.gallery.install.author")}>
          <Text style={styles.value}>{plugin.author}</Text>
        </SettingsRow>
      ) : null}
      <SettingsRow label={t("settings.plugins.gallery.install.source")}>
        <Text style={styles.value} numberOfLines={1}>
          {plugin.sourceLabel}
        </Text>
      </SettingsRow>
      {plugin.version ? (
        <SettingsRow label={t("settings.plugins.gallery.install.version")}>
          <Text style={styles.value}>{plugin.version}</Text>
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
      case "failed":
        return t("settings.plugins.states.errorTitle");
      case "local":
      case "permission":
        return t("settings.plugins.gallery.hosts.notInstalled");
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

/** The hosts to pick from, and the plugin as they would install it. */
function useInstallPlan(gallery: PluginGallery, target: InstallTarget) {
  const { i18n } = useTranslation();
  // Connected read-only hosts are omitted; hosts that are not ready stay listed with their state
  // (e.g. Offline) because their permissions are not current until they connect.
  const hosts = gallery.hosts.filter((host) => host.state !== "ready" || host.canManage);
  const picked = target.kind === "plugin" ? target.plugin : undefined;
  const installable = picked ?? TYPED_SOURCE;
  const entry =
    picked && gallery.plugins.find(({ id, listingId }) => [id, listingId].includes(picked.subject));
  const [chosen, setChosen] = useState<readonly string[]>(
    () =>
      (target.kind === "plugin" && target.serverIds) ||
      defaultInstallHosts({
        hosts,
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
  const states = hosts.map((host) => ({ host, state: installHostState(host, installable, entry) }));
  const { listingId, readerId } = picked ?? {};
  const candidates = states.flatMap(({ host, state }) =>
    state === "available" ? [host.serverId] : [],
  );
  const answers = useFreshListings(
    [...new Set([readerId, ...candidates])].flatMap((serverId) =>
      listingId && serverId ? [{ serverId, listingId }] : [],
    ),
  );
  const confirmed = picked && confirmChoice(picked, answers, i18n.language);
  const choices = states.map(({ host, state }): { host: PluginHost; state: HostChoiceState } => ({
    host,
    state: state === "available" ? (confirmed?.matches.get(host.serverId) ?? state) : state,
  }));
  // A host can go offline, or get the plugin from elsewhere, while the sheet is open.
  const targets = choices.filter(
    ({ host, state }) => isOffered(state) && chosen.includes(host.serverId),
  );
  return {
    /** The plugin with the facts to confirm. Undefined for a typed source. */
    plugin: confirmed?.choice,
    choices,
    selected: targets.map(({ host }) => host),
    checking: targets.some(({ state }) => state === "checking"),
    setChosen,
    toggle,
  };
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
  const { commands, hosts } = gallery;
  const { plugin, choices, selected, checking, setChosen, toggle } = useInstallPlan(
    gallery,
    target,
  );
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
    if (plugin) {
      void commands.install(plugin, targets);
      onClose();
      return;
    }
    const retry = await sourceInstall.start(commands, source.trim(), targets);
    if (retry === null) return;
    if (retry.length === 0) onClose();
    else setChosen(retry);
  }, [commands, onClose, plugin, selected, setChosen, source, sourceInstall]);

  const title = plugin
    ? t("settings.plugins.gallery.install.title", { name: plugin.name })
    : t("settings.plugins.gallery.install.sourceTitle");
  const header = useMemo<SheetHeader>(() => ({ title }), [title]);

  const picksHosts = hosts.length > 1;
  const onlyHostLacksListing = !picksHosts && choices.some(({ state }) => state === "missing");
  let confirmLabel = t("settings.plugins.gallery.actions.install");
  if (running) confirmLabel = t("settings.plugins.gallery.actions.installing");
  else if (picksHosts && selected.length > 0)
    confirmLabel = t("settings.plugins.gallery.hosts.installOn", { where: where(selected) });
  const canInstall =
    selected.length > 0 &&
    !checking &&
    // Until a host's settings are read, the sheet cannot say whether installing turns plugins on.
    selected.every((host) => host.pluginsEnabled !== undefined) &&
    (plugin !== undefined || source.trim().length > 0);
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
          loading={running || checking}
          testID="plugin-install-confirm"
        >
          {confirmLabel}
        </Button>
      </View>
    ),
    [canInstall, checking, confirm, confirmLabel, onClose, running, t],
  );
  const docsLink = useMemo(
    () => <ExternalLink href={PLUGIN_SOURCE_DOCS_URL} label={t("settings.plugins.docs")} />,
    [t],
  );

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
        {plugin ? (
          <PluginFacts plugin={plugin} />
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
        {plugin && plugin.reviewNotes > 0 && !onlyHostLacksListing ? (
          <Alert
            size="sm"
            variant="warning"
            title={t("settings.plugins.gallery.install.reviewNotesWarning", {
              count: plugin.reviewNotes,
            })}
          />
        ) : null}
        {onlyHostLacksListing ? (
          <Alert
            size="sm"
            variant="error"
            title={t("settings.plugins.gallery.hosts.listingMissing")}
          />
        ) : (
          <InstallWarning hosts={picksHosts ? selected : hosts} />
        )}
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
