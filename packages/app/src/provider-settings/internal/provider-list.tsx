import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsAddRow, SettingsCard } from "@/components/settings";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { createCardRowGeometry } from "@/components/ui/control-geometry";
import { settingsStyles } from "@/styles/settings";
import { buildProviderDefinitions } from "@/utils/provider-definitions";
import { useCanAddProvider, type AddProvider } from "./add-provider-action";
import { AddProviderSheet } from "./add-provider-sheet";
import type { ProviderEntry } from "./provider-config";
import { useProviderDetail } from "./provider-detail";
import { ProviderGlyph } from "./provider-glyph";
import { useProviderMenu } from "./provider-menu";
import { ProviderNotice } from "./provider-notice";
import { ProviderRow } from "./provider-row";
import { readRowSummary } from "./row-summary";
import type { ProviderSheetFrame } from "./sheet-frame";
import { useProviderInstallation } from "./use-provider-installation";

export interface ProviderListProps {
  serverId: string;
  /** Opens the Add provider sheet, which the list draws. */
  addProvider: AddProvider;
  /** Opens a provider's detail wherever the host shows it: a Settings page or a sheet. */
  onOpenProvider: (providerId: string) => void;
  /** A provider was removed from its row; close whatever still shows it. */
  onRemoved?: (serverId: string, providerId: string) => void;
  /** The provider whose page is open beside the list. */
  selectedProviderId?: string | null;
  /** Where the sheets the list opens sit. Defaults to a sheet over the current screen. */
  sheetFrame?: ProviderSheetFrame;
}

/** The host's providers, each saying how it is, and the way to add one. */
export function ProviderList({
  serverId,
  addProvider,
  onOpenProvider,
  onRemoved,
  selectedProviderId,
  sheetFrame,
}: ProviderListProps) {
  const { t } = useTranslation();
  const canAdd = useCanAddProvider(serverId);
  const { close: closeAddProvider } = addProvider;
  const handleAdded = useCallback(
    (providerId: string) => {
      closeAddProvider();
      onOpenProvider(providerId);
    },
    [closeAddProvider, onOpenProvider],
  );
  const { entries, isLoading } = useProvidersSnapshot(serverId);
  const definitions = useMemo(() => buildProviderDefinitions(entries), [entries]);

  let body: React.ReactNode;
  if (!canAdd) {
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
              // The host is part of the key, so nothing read on one host shows on another.
              key={`${serverId}:${definition.id}`}
              serverId={serverId}
              entry={entry}
              label={definition.label}
              selected={selectedProviderId === definition.id}
              onOpen={onOpenProvider}
              onRemoved={onRemoved}
            />
          );
        })}
        <SettingsAddRow
          label={t("settings.providers.addProvider")}
          onPress={addProvider.open}
          testID="provider-list-add-row"
        />
      </SettingsCard>
    );
  }

  return (
    <>
      <View style={settingsStyles.section} testID="host-page-providers-card">
        {body}
      </View>
      {canAdd ? (
        <AddProviderSheet
          serverId={serverId}
          visible={addProvider.opened}
          onClose={closeAddProvider}
          onAdded={handleAdded}
          frame={sheetFrame}
        />
      ) : null}
    </>
  );
}

/** A row reads its provider itself, as its page does; both share the same requests. */
function ListedProvider({
  serverId,
  entry,
  label,
  selected,
  onOpen,
  onRemoved,
}: {
  serverId: string;
  entry: ProviderEntry;
  label: string;
  selected: boolean;
  onOpen: (provider: string) => void;
  onRemoved: ProviderListProps["onRemoved"];
}) {
  const handleRemoved = useCallback(
    () => onRemoved?.(serverId, entry.provider),
    [entry.provider, onRemoved, serverId],
  );
  const detail = useProviderDetail({
    serverId,
    provider: entry.provider,
    onRemoved: handleRemoved,
  });
  const { menu, overlays } = useProviderMenu({
    serverId,
    detail,
    entry,
    onOpenProvider: onOpen,
  });
  const { removing } = detail;
  // A detail opened on a provider being removed would outlive the removal that closes it.
  const handleOpen = useCallback(
    (provider: string) => {
      if (!removing) onOpen(provider);
    },
    [onOpen, removing],
  );
  const icon = useMemo(
    () => <ProviderGlyph serverId={serverId} provider={entry.provider} />,
    [entry.provider, serverId],
  );
  const rowMenu = useMemo(
    () => ({ ...menu, testID: `provider-row-menu-${entry.provider}` }),
    [entry.provider, menu],
  );
  return (
    <>
      <ProviderRow
        provider={entry.provider}
        label={label}
        icon={icon}
        summary={readRowSummary(entry, detail.installation)}
        checking={detail.checking}
        menu={rowMenu}
        enabled={entry.enabled}
        busy={detail.toggling || detail.removing}
        selected={selected}
        onOpen={handleOpen}
        onToggle={detail.setEnabled}
      />
      {/* Outside the row: a press or the pointer in a sheet is not one on the row. */}
      {overlays}
    </>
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
