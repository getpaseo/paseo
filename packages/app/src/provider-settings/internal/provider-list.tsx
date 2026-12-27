import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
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
import { useProviderOrder } from "./provider-order";
import { ProviderRow } from "./provider-row";
import { canSetEnabled } from "./blocker";
import { readRowSummary } from "./row-summary";
import type { ProviderSheetFrame } from "./sheet-frame";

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
  const listed = useMemo(() => readListedProviders(entries), [entries]);
  const { rows, canReorder, reorder } = useProviderOrder(serverId, listed);
  const handleDragEnd = useCallback(
    (next: ListedRow[]) => reorder(next.map((row) => row.id)),
    [reorder],
  );
  const renderProvider = useCallback(
    ({ item, isActive }: DraggableRenderItemInfo<ListedRow>) => (
      <View style={settingsStyles.rowBorder}>
        <ListedProvider
          serverId={serverId}
          entry={item.entry}
          label={item.label}
          selected={selectedProviderId === item.id}
          reorderable={canReorder}
          dragging={isActive}
          onOpen={onOpenProvider}
          onRemoved={onRemoved}
        />
      </View>
    ),
    [canReorder, onOpenProvider, onRemoved, selectedProviderId, serverId],
  );
  // The host is part of the key, so nothing read on one host shows on another.
  const providerKey = useCallback((row: ListedRow) => `${serverId}:${row.id}`, [serverId]);

  let body: React.ReactNode;
  if (!canAdd) {
    body = <ProviderNotice message={t("settings.providers.unavailable")} />;
  } else if (isLoading) {
    body = <ProviderRowsSkeleton />;
  } else {
    body = (
      <SettingsCard testID="provider-list">
        <DraggableList
          data={rows}
          keyExtractor={providerKey}
          renderItem={renderProvider}
          onDragEnd={handleDragEnd}
          extraData={renderProvider}
          scrollEnabled={false}
          scaleActiveRow={false}
          useDragHandle
          containerStyle={styles.rows}
        />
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
          opening={addProvider.opening}
          onClose={closeAddProvider}
          onAdded={handleAdded}
          frame={sheetFrame}
        />
      ) : null}
    </>
  );
}

interface ListedRow {
  id: string;
  label: string;
  entry: ProviderEntry;
}

/** The providers the list shows, in the host's order. */
function readListedProviders(entries: ProviderEntry[] | undefined): ListedRow[] {
  return buildProviderDefinitions(entries).flatMap(({ id, label }) => {
    const entry = entries?.find((candidate) => candidate.provider === id);
    return entry ? [{ id, label, entry }] : [];
  });
}

/** A row reads its provider itself, as its page does; both share the same requests. */
function ListedProvider({
  serverId,
  entry,
  label,
  selected,
  reorderable,
  dragging,
  onOpen,
  onRemoved,
}: {
  serverId: string;
  entry: ProviderEntry;
  label: string;
  selected: boolean;
  reorderable: boolean;
  dragging: boolean;
  onOpen: (provider: string) => void;
  onRemoved: ProviderListProps["onRemoved"];
}) {
  const reorder = useMemo(() => (reorderable ? { dragging } : undefined), [dragging, reorderable]);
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
        enabled={canSetEnabled(entry, detail.installation.state) ? detail.enabled : null}
        busy={detail.toggling || detail.removing}
        selected={selected}
        reorder={reorder}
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
  // Every row carries its own top border, so none changes height when a drop makes it first or
  // takes it off the top. The first row's border goes under the card's.
  rows: {
    marginTop: -1,
  },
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
