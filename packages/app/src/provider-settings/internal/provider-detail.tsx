import { useCallback, useMemo } from "react";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { ProviderAuthentication } from "@/authentication";
import { ProviderInstallationSection } from "@/components/provider-installation-section";
import { readAcpProviderInstallGuide } from "@/hooks/use-acp-provider-catalog";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  readDetailPresence,
  readDetailSections,
  readShownInstallation,
  type DetailPresence,
} from "./detail-sections";
import { AdvancedSection } from "./advanced-section";
import { readCustomCommand } from "./custom-command";
import { readMissingSecret, readSettingValues } from "./instance-settings";
import { useShownSettings } from "./use-shown-settings";
import {
  useEnabledSwitch,
  useProviderConfigActions,
  useProviderSettingsWriter,
  type ProviderEntry,
} from "./provider-config";
import { ProviderModels } from "./provider-models";
import { ProviderNotice } from "./provider-notice";
import type { ProviderRefresh } from "./provider-refresh";
import { useProviderRemoval } from "./provider-removal";
import { ProviderSettingsForm } from "./provider-settings-form";
import { useSheetOpening } from "./sheet-opening";
import { SignInCommand } from "./sign-in-command";
import {
  useProviderInstallation,
  type ProviderInstallationRead,
} from "./use-provider-installation";

export interface ProviderDetailState {
  provider: string;
  /** The provider's name, kept while this page removes it. */
  label: string;
  presence: DetailPresence;
  /** Config owns the provider, so Remove can delete it. */
  canRemove: (entry: ProviderEntry) => boolean;
  /** A Remove is running, or has succeeded and whatever shows the provider is closing. */
  removing: boolean;
  remove: () => void;
  /** What the Enabled switch shows. */
  enabled: boolean;
  /** The Enabled switch is being saved. */
  toggling: boolean;
  setEnabled: (enabled: boolean) => void;
  installation: ProviderInstallationRead;
  /** A Check again is running, asked for on the row or the page. */
  checking: boolean;
  /** Asks for the provider's status, version and models again. */
  checkAgain: () => void;
  /** The sheet that renames the provider. Each opening is counted, so it starts a fresh form. */
  renameSheet: { visible: boolean; opening: number };
  startRenaming: () => void;
  stopRenaming: () => void;
}

/**
 * What one provider shows and does, for its list row and for its detail's header and body. A
 * provider being removed leaves the host's list before the removal answers; its detail keeps
 * showing it until the frame closes. A caller is keyed by host and provider, so nothing read for
 * one carries over.
 */
export function useProviderDetail({
  serverId,
  provider,
  onRemoved,
}: {
  serverId: string;
  provider: string;
  /** The provider was removed; leave its detail. */
  onRemoved: () => void;
}): ProviderDetailState {
  const { entries, error, refresh } = useProvidersSnapshot(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const { canRemove, remove, setEnabled } = useProviderConfigActions(serverId);
  const listed = Boolean(entries?.some((entry) => entry.provider === provider));
  const removing = useProviderRemoval({ serverId, providerId: provider, listed });
  const renameSheet = useSheetOpening();
  const { open: startRenaming, close: stopRenaming } = renameSheet;
  const presence = readDetailPresence({ provider, connected, entries, error, removing });
  const shown = presence.kind === "found" ? presence.entry : null;
  const label = shown?.label ?? provider;
  const enabledSwitch = useEnabledSwitch(serverId, provider, shown?.enabled ?? false);
  const installation = useProviderInstallation({ serverId, provider, entry: shown });
  const handleRemove = useCallback(() => {
    if (!shown) return;
    void remove(shown, label).then((removed) => {
      if (removed) onRemoved();
      return removed;
    });
  }, [label, onRemoved, remove, shown]);
  const handleSetEnabled = useCallback(
    (enabled: boolean) => setEnabled(provider, enabled),
    [provider, setEnabled],
  );
  // A row and the page beside it each hold this state, so they read a check from its mutation.
  const checkKey = ["provider-check", serverId, provider];
  const refreshInstallation = installation.refresh;
  const { mutate: check } = useMutation({
    mutationKey: checkKey,
    // The host may be on this machine or the local network while the browser reports offline.
    networkMode: "always",
    mutationFn: () => Promise.allSettled([refresh([provider]), refreshInstallation()]),
  });
  const checking = useIsMutating({ mutationKey: checkKey }) > 0;
  const checkAgain = useCallback(() => check(), [check]);
  return {
    provider,
    label,
    presence,
    canRemove,
    removing: removing !== null,
    remove: handleRemove,
    enabled: enabledSwitch.enabled,
    toggling: enabledSwitch.saving,
    setEnabled: handleSetEnabled,
    installation,
    checking,
    checkAgain,
    renameSheet: { visible: renameSheet.visible, opening: renameSheet.opening },
    startRenaming,
    stopRenaming,
  };
}

/**
 * The name and description of a duplicate or a custom command provider are the user's, once the
 * host's config says what they are. The host reports `extends` only for a duplicate.
 */
export function useRenamable(serverId: string, entry: ProviderEntry): boolean {
  const instances = useHostFeature(serverId, "providerInstances");
  const { config } = useDaemonConfig(serverId);
  if (!instances || !config) return false;
  return Boolean(entry.extends) || readCustomCommand(entry.provider, config.providers) !== null;
}

/** The parts of a provider's detail that follow from its state. */
export function readProviderView({
  detail,
  entry,
  instances,
}: {
  detail: ProviderDetailState;
  entry: ProviderEntry;
  /** The host can set a provider's settings and secrets. */
  instances: boolean;
}) {
  // Only a host that can save the provider's secrets has a field to send the user to.
  const missingSecret = instances ? readMissingSecret(entry.instanceSettings) : null;
  const installation = readShownInstallation({
    entry,
    installation: detail.installation.state,
    installGuide: readAcpProviderInstallGuide(detail.provider),
  });
  const refresh: ProviderRefresh = {
    checkedAt: entry.fetchedAt,
    // The probe running again is a refresh too, whoever asked for it.
    busy: detail.checking || entry.status === "loading",
    run: detail.checkAgain,
  };
  return { missingSecret, installation, refresh };
}

/**
 * The sections as the page's own settings have them, and the values that decide them. The header
 * and the body both read this, so Refresh is in one of them and never both.
 */
export function useShownSections({
  serverId,
  detail,
  entry,
}: {
  serverId: string;
  detail: ProviderDetailState;
  entry: ProviderEntry;
}) {
  const { missingSecret } = useShownSettings({
    serverId,
    providerId: entry.provider,
    settings: entry.instanceSettings,
  });
  return readDetailSections({
    entry,
    missingSecret,
    installation: detail.installation,
    installGuide: readAcpProviderInstallGuide(detail.provider),
  });
}

/**
 * Everything about one provider under its header: an instance's settings and sign-in, its
 * installation, what it launches, then its custom models and the models it reports. The page and
 * the sheet frame the same body.
 *
 * The reported models come last: the list comes and goes with the provider's status and its length
 * changes, so nothing sits under it.
 */
export function ProviderDetail(props: ProviderDetailProps) {
  // Keyed so that nothing typed for one account, a secret above all, reaches another.
  return <AccountDetail key={`${props.serverId}:${props.detail.provider}`} {...props} />;
}

interface ProviderDetailProps {
  serverId: string;
  detail: ProviderDetailState;
  onSettingsDirtyChange?: (dirty: boolean) => void;
}

function AccountDetail({ serverId, detail, onSettingsDirtyChange }: ProviderDetailProps) {
  const { presence } = detail;
  if (presence.kind !== "found") return <AbsentProvider presence={presence} />;
  return (
    <FoundProvider
      serverId={serverId}
      detail={detail}
      entry={presence.entry}
      onSettingsDirtyChange={onSettingsDirtyChange}
    />
  );
}

function FoundProvider({
  serverId,
  detail,
  entry,
  onSettingsDirtyChange,
}: ProviderDetailProps & {
  entry: ProviderEntry;
}) {
  const { installation } = detail;
  const instances = useHostFeature(serverId, "providerInstances");
  const view = readProviderView({ detail, entry, instances });
  const sections = useShownSections({ serverId, detail, entry });

  return (
    <View testID="provider-detail">
      {instances && entry.instanceSettings ? (
        <InstanceSettings
          serverId={serverId}
          provider={entry.provider}
          settings={entry.instanceSettings}
          onDirtyChange={onSettingsDirtyChange}
        />
      ) : null}
      {instances && entry.signInCommand ? <SignInCommand command={entry.signInCommand} /> : null}
      <ProviderAuthentication serverId={serverId} entry={entry} />
      <ProviderInstallationSection
        state={sections.installation}
        updates={sections.updates}
        action={installation.action}
      />
      {instances ? (
        <AdvancedSection serverId={serverId} provider={entry.provider} disabled={detail.removing} />
      ) : null}
      {sections.models ? (
        <ProviderModels
          serverId={serverId}
          entry={entry}
          refresh={sections.checkedIn === "models" ? view.refresh : null}
        />
      ) : null}
    </View>
  );
}

function AbsentProvider({ presence }: { presence: Exclude<DetailPresence, { kind: "found" }> }) {
  const { t } = useTranslation();
  const messages = {
    loading: t("settings.providers.loading"),
    missing: t("settings.providers.detail.notOnHost"),
    offline: t("settings.providers.unavailable"),
  };
  const message = presence.kind === "failed" ? presence.message : messages[presence.kind];
  return <ProviderNotice message={message} testID={`provider-detail-${presence.kind}`} />;
}

function InstanceSettings({
  serverId,
  provider,
  settings,
  onDirtyChange,
}: {
  serverId: string;
  provider: string;
  /** From the host's snapshot, which is what says whether a secret is stored. */
  settings: NonNullable<ProviderEntry["instanceSettings"]>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const writer = useProviderSettingsWriter(serverId, provider);
  const { config } = useDaemonConfig(serverId);
  // Feed strictly accepted host config (never optimistic in-flight picks) so isDirty and leave
  // guards stay armed while Save is in flight until the host accepts the write.
  const values = useMemo(
    () => (config ? readSettingValues(settings.fields, config, provider) : null),
    [config, provider, settings.fields],
  );
  // A write sends the stored record back whole, so there is nothing to edit until it has loaded.
  if (!values) return null;
  return (
    <ProviderSettingsForm
      settings={settings}
      values={values}
      writer={writer}
      onDirtyChange={onDirtyChange}
    />
  );
}
