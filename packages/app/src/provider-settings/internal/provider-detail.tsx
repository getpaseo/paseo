import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { ProviderAuthentication } from "@/authentication";
import { ProviderInstallationSection } from "@/components/provider-installation-section";
import {
  useProviderInstallation,
  type ProviderInstallationRead,
} from "@/components/provider-installation";
import { readAcpProviderInstallGuide } from "@/hooks/use-acp-provider-catalog";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  readDetailPresence,
  readShownInstallation,
  readShownModels,
  type DetailPresence,
} from "./detail-sections";
import { AdvancedSection } from "./advanced-section";
import { readMissingSecret } from "./instance-settings";
import { useSettingValues } from "./use-setting-values";
import {
  useProviderConfigActions,
  useProviderSettingsWriter,
  type ProviderEntry,
} from "./provider-config";
import { ProviderModels } from "./provider-models";
import { ProviderNotice } from "./provider-notice";
import type { ProviderRefresh } from "./provider-refresh";
import { ProviderSettingsForm } from "./provider-settings-form";
import { SignInCommand } from "./sign-in-command";

export interface ProviderDetailState {
  provider: string;
  /** The provider's name, kept while this page removes it. */
  label: string;
  presence: DetailPresence;
  /** Config owns the provider, so Remove can delete it. */
  canRemove: (entry: ProviderEntry) => boolean;
  /** This page's Remove is running, or has succeeded and the page is closing. */
  removing: boolean;
  remove: () => void;
  /** The Enabled switch is being saved. */
  toggling: boolean;
  setEnabled: (enabled: boolean) => void;
  installation: ProviderInstallationRead;
  /** This page's Check again is running. */
  checking: boolean;
  /** Asks for the provider's status, version and models again. */
  checkAgain: () => void;
  /** The sheet that renames the provider. Each opening is counted, so it starts a fresh form. */
  renameSheet: { visible: boolean; opening: number };
  startRenaming: () => void;
  stopRenaming: () => void;
}

/**
 * What a provider's detail shows and does, shared by the frame's header and the body. A provider
 * this page removes leaves the host's list before the removal answers; both keep showing it until
 * the frame closes. A frame is keyed by host and provider, so nothing read for one carries over.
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
  const { entries, error, refresh, isRefreshing } = useProvidersSnapshot(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const { canRemove, remove, removing, setEnabled, togglingProviderId } =
    useProviderConfigActions(serverId);
  const [renameSheet, setRenameSheet] = useState({ visible: false, opening: 0 });
  const startRenaming = useCallback(
    () => setRenameSheet(({ opening }) => ({ visible: true, opening: opening + 1 })),
    [],
  );
  const stopRenaming = useCallback(
    () => setRenameSheet(({ opening }) => ({ visible: false, opening })),
    [],
  );
  const presence = readDetailPresence({ provider, connected, entries, error, removing });
  const shown = presence.kind === "found" ? presence.entry : null;
  const label = shown?.label ?? provider;
  const installation = useProviderInstallation({
    serverId,
    provider,
    // Its answer belongs to the entry's settings, so there is nothing to ask before the entry.
    visible: shown !== null,
    settings: shown?.instanceSettings,
  });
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
  const refreshInstallation = installation.refresh;
  const checkAgain = useCallback(() => {
    void refresh([provider]);
    refreshInstallation();
  }, [provider, refresh, refreshInstallation]);
  return {
    provider,
    label,
    presence,
    canRemove,
    removing: removing?.provider === provider,
    remove: handleRemove,
    toggling: togglingProviderId === provider,
    setEnabled: handleSetEnabled,
    installation,
    checking: isRefreshing || installation.refreshing,
    checkAgain,
    renameSheet,
    startRenaming,
    stopRenaming,
  };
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
    secretMissing: missingSecret !== null,
  });
  const refresh: ProviderRefresh = {
    checkedAt: entry.fetchedAt,
    // The probe running again is a refresh too, whoever asked for it.
    busy: detail.checking || entry.status === "loading",
    run: detail.checkAgain,
  };
  const models = readShownModels(entry, installation);
  return {
    missingSecret,
    installation,
    models,
    refresh,
    // The model list says when the provider was last checked; without it the status line does.
    checkedIn: models === "all" ? ("models" as const) : ("status" as const),
  };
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
}

function AccountDetail({ serverId, detail }: ProviderDetailProps) {
  const { presence, installation } = detail;
  const instances = useHostFeature(serverId, "providerInstances");
  if (presence.kind !== "found") return <AbsentProvider presence={presence} />;

  const entry = presence.entry;
  const view = readProviderView({ detail, entry, instances });

  return (
    <View testID="provider-detail">
      {instances && entry.instanceSettings ? (
        <InstanceSettings
          serverId={serverId}
          provider={entry.provider}
          settings={entry.instanceSettings}
        />
      ) : null}
      {instances && entry.signInCommand ? <SignInCommand command={entry.signInCommand} /> : null}
      <ProviderAuthentication serverId={serverId} entry={entry} />
      <ProviderInstallationSection
        state={view.installation}
        updates={installation.updates}
        action={installation.action}
      />
      {instances ? <AdvancedSection serverId={serverId} provider={entry.provider} /> : null}
      {view.models ? (
        <ProviderModels
          serverId={serverId}
          entry={entry}
          refresh={view.checkedIn === "models" ? view.refresh : null}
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
}: {
  serverId: string;
  provider: string;
  settings: NonNullable<ProviderEntry["instanceSettings"]>;
}) {
  const writer = useProviderSettingsWriter(serverId, provider);
  const { config } = useDaemonConfig(serverId);
  const values = useSettingValues({ serverId, providerId: provider, fields: settings.fields });
  // A write sends the stored record back whole, so there is nothing to edit until it has loaded.
  if (!config) return null;
  return <ProviderSettingsForm settings={settings} values={values} writer={writer} />;
}
