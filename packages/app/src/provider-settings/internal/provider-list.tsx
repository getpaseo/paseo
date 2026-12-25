import Plus from "lucide-react-native/icons/plus";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useProviderInstallation } from "@/components/provider-installation";
import { SettingsAddRow, SettingsCard, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { createCardRowGeometry } from "@/components/ui/control-geometry";
import { buildProviderDefinitions } from "@/utils/provider-definitions";
import { AddProviderSheet } from "./add-provider-sheet";
import { InstanceSheet } from "./instance-sheet";
import { useProviderConfigActions, type ProviderEntry } from "./provider-config";
import { ProviderGlyph } from "./provider-glyph";
import { ProviderNotice } from "./provider-notice";
import { ProviderRow } from "./provider-row";
import { readRowSummary } from "./row-summary";
import type { ProviderSheetFrame } from "./sheet-frame";

export interface ProviderListProps {
  serverId: string;
  /** Opens a provider's detail wherever the host shows it: a Settings page or a sheet. */
  onOpenProvider: (providerId: string) => void;
  /** The provider whose page is open beside the list. */
  selectedProviderId?: string | null;
  /** Where the sheets the list opens sit. Defaults to a sheet over the current screen. */
  sheetFrame?: ProviderSheetFrame;
}

/** The host's providers, each saying how it is, and the way to add one. */
export function ProviderList({
  serverId,
  onOpenProvider,
  selectedProviderId,
  sheetFrame,
}: ProviderListProps) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId) && serverId.length > 0;
  const { entries, isLoading } = useProvidersSnapshot(serverId);
  const { setEnabled, togglingProviderId } = useProviderConfigActions(serverId);
  const definitions = useMemo(() => buildProviderDefinitions(entries), [entries]);
  const instances = useHostFeature(serverId, "providerInstances");
  const [duplicating, setDuplicating] = useState(false);
  const openDuplicate = useCallback(() => setDuplicating(true), []);
  const closeDuplicate = useCallback(() => setDuplicating(false), []);
  const [adding, setAdding] = useState(false);
  const openAdd = useCallback(() => setAdding(true), []);
  const closeAdd = useCallback(() => setAdding(false), []);
  const handleAdded = useCallback(
    (providerId: string) => {
      setAdding(false);
      setDuplicating(false);
      onOpenProvider(providerId);
    },
    [onOpenProvider],
  );

  const addButton = useMemo(
    () =>
      isConnected ? (
        <Button
          variant="ghost"
          leftIcon={Plus}
          onPress={openAdd}
          accessibilityLabel={t("settings.providers.addProvider")}
          testID="provider-list-add"
        >
          {t("settings.providers.list.add")}
        </Button>
      ) : null,
    [isConnected, openAdd, t],
  );

  let body: React.ReactNode;
  if (!isConnected) {
    body = <ProviderNotice message={t("settings.providers.unavailable")} />;
  } else if (isLoading) {
    body = <ProviderRowsSkeleton />;
  } else {
    body = (
      <SettingsCard testID="provider-list">
        {definitions.map((definition) => {
          const entry = entries?.find((candidate) => candidate.provider === definition.id);
          if (!entry) return null;
          return (
            <ListedProvider
              key={definition.id}
              serverId={serverId}
              entry={entry}
              label={definition.label}
              toggling={togglingProviderId === definition.id}
              selected={selectedProviderId === definition.id}
              onOpen={onOpenProvider}
              onToggle={setEnabled}
            />
          );
        })}
        <SettingsAddRow
          label={t("settings.providers.addProvider")}
          onPress={openAdd}
          testID="provider-list-add-row"
        />
        {instances ? (
          <SettingsAddRow
            label={t("settings.providers.instance.duplicateProvider")}
            onPress={openDuplicate}
            testID="provider-list-duplicate-row"
          />
        ) : null}
      </SettingsCard>
    );
  }

  return (
    <>
      <SettingsSection
        title={t("settings.providers.title")}
        trailing={addButton}
        testID="host-page-providers-card"
      >
        {body}
      </SettingsSection>
      {isConnected ? (
        <AddProviderSheet
          serverId={serverId}
          visible={adding}
          onClose={closeAdd}
          onAdded={handleAdded}
          frame={sheetFrame}
        />
      ) : null}
      {isConnected && instances ? (
        <InstanceSheet
          serverId={serverId}
          visible={duplicating}
          onClose={closeDuplicate}
          onCreated={handleAdded}
          frame={sheetFrame}
        />
      ) : null}
    </>
  );
}

/** A row reads its provider's installation itself; the detail shares the same requests. */
function ListedProvider({
  serverId,
  entry,
  label,
  toggling,
  selected,
  onOpen,
  onToggle,
}: {
  serverId: string;
  entry: ProviderEntry;
  label: string;
  toggling: boolean;
  selected: boolean;
  onOpen: (provider: string) => void;
  onToggle: (provider: string, enabled: boolean) => void;
}) {
  const installation = useProviderInstallation({
    serverId,
    provider: entry.provider,
    visible: true,
  });
  const icon = useMemo(
    () => <ProviderGlyph serverId={serverId} provider={entry.provider} />,
    [entry.provider, serverId],
  );
  return (
    <ProviderRow
      provider={entry.provider}
      label={label}
      icon={icon}
      summary={readRowSummary(entry, installation)}
      enabled={entry.enabled}
      toggling={toggling}
      selected={selected}
      onOpen={onOpen}
      onToggle={onToggle}
    />
  );
}

const SKELETON_ROW_KEYS = [0, 1, 2, 3].map((index) => `provider-skeleton-row-${index}`);

function ProviderRowsSkeleton() {
  const { t } = useTranslation();
  const pulse = useSkeletonPulse();
  return (
    <View accessibilityLabel={t("settings.providers.loading")}>
      <SettingsCard testID="providers-skeleton">
        {SKELETON_ROW_KEYS.map((key) => (
          <View key={key} style={styles.skeletonRow}>
            <View style={styles.skeletonContent}>
              <SkeletonPulse pulse={pulse} style={styles.skeletonIcon} />
              <SkeletonPulse pulse={pulse} style={styles.skeletonTitle} />
            </View>
            <SkeletonPulse pulse={pulse} style={styles.skeletonSwitch} />
          </View>
        ))}
      </SettingsCard>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  skeletonRow: createCardRowGeometry(theme),
  skeletonContent: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  skeletonIcon: {
    width: 16,
    height: 16,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  skeletonTitle: {
    width: 160,
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonSwitch: {
    width: 36,
    height: 20,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
}));
