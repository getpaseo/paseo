import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { useIsFocused } from "expo-router/react-navigation";
import { useTranslation } from "react-i18next";
import Plus from "lucide-react-native/icons/plus";
import { StyleSheet } from "react-native-unistyles";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { DraggableList } from "@/components/draggable-list";
import type { DraggableRenderItemInfo } from "@/components/draggable-list.types";
import { SettingsAddRow } from "@/components/settings";
import {
  SettingsListAndItem,
  useIsSettingsListColumn,
  type SettingsListAndItemProps,
} from "@/components/settings/list-and-item";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useSettingsSearch } from "@/navigation/settings-presentation";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { HostOfflineConnectionBanner } from "@/screens/settings/host-page";
import { settingsStyles } from "@/styles/settings";
import { buildAgentProfileTags } from "../internal/profile-summary";
import {
  useAgentProfileActions,
  useReportAgentProfileWriteError,
} from "../internal/use-agent-profile-actions";
import { useAgentProfiles } from "../internal/use-agent-profiles";
import {
  AgentProfileRow,
  type AgentProfileRowLayout,
  ROSTER_COL_PROFILE_WIDTH,
  ROSTER_COL_RUNTIME_WIDTH,
  ROSTER_TRAILING_WIDTH,
} from "./agent-profile-row";
import { AgentProfilesNotice, unavailableMessageKey } from "./agent-profiles-notice";

/** Minimum roster width to keep the 3-column table readable; below this rows stack cleanly. */
const WIDE_ROSTER_MIN_WIDTH = 720;

function profileKey(profile: AgentProfile): string {
  return profile.id;
}

function matchesProfileQuery(
  profile: AgentProfile,
  normalizedQuery: string,
  entries: readonly ProviderSnapshotEntry[] | undefined,
  formatFeatureCount: (count: number) => string,
  systemPromptLabel: string,
): boolean {
  if (
    profile.name.toLowerCase().includes(normalizedQuery) ||
    profile.systemPrompt?.toLowerCase().includes(normalizedQuery) ||
    profile.notes?.toLowerCase().includes(normalizedQuery) ||
    profile.model?.toLowerCase().includes(normalizedQuery) ||
    profile.provider.toLowerCase().includes(normalizedQuery)
  ) {
    return true;
  }
  const tags = buildAgentProfileTags({
    profile,
    entries,
    formatFeatureCount,
    systemPromptLabel,
  });
  return tags.some((tag) => tag.label.toLowerCase().includes(normalizedQuery));
}

function RosterTableHeader(): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.tableHeader}>
      <View style={styles.tableHeaderColumns}>
        <Text style={[styles.tableHeaderText, styles.colProfileHeader]} numberOfLines={1}>
          {t("settings.host.agentProfiles.columns.profile")}
        </Text>
        <Text style={[styles.tableHeaderText, styles.colRuntimeHeader]} numberOfLines={1}>
          {t("settings.host.agentProfiles.columns.runtime")}
        </Text>
        <Text style={[styles.tableHeaderText, styles.colNotesHeader]} numberOfLines={1}>
          {t("settings.host.agentProfiles.columns.whenToUse")}
        </Text>
      </View>
      <View style={styles.tableHeaderTrailingSpacer} />
    </View>
  );
}

function RosterCardContent({
  serverId,
  profilesLoaded,
  isOffline,
  totalCount,
  filteredProfiles,
  selectedProfileId,
  isFiltering,
  searchQuery,
  rowLayout,
  entries,
  renderDraggableItem,
  onDragEnd,
  onAddOpen,
  onEditOpen,
  onDuplicate,
  onRemove,
  onMoveUp,
  onMoveDown,
  onMoveToTop,
}: {
  serverId: string;
  profilesLoaded: boolean;
  isOffline: boolean;
  totalCount: number;
  filteredProfiles: AgentProfile[];
  selectedProfileId: string | null;
  isFiltering: boolean;
  searchQuery: string;
  rowLayout: AgentProfileRowLayout;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  renderDraggableItem: (info: DraggableRenderItemInfo<AgentProfile>) => ReactElement;
  onDragEnd: (next: AgentProfile[]) => void;
  onAddOpen: () => void;
  onEditOpen: (id: string) => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
  onMoveUp: (id: string) => void;
  onMoveDown: (id: string) => void;
  onMoveToTop: (id: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  if (!profilesLoaded) {
    return (
      <View style={styles.emptyCard}>
        <Text style={styles.emptyText}>{t("common.loading")}</Text>
      </View>
    );
  }
  if (totalCount === 0) {
    return (
      <View style={styles.emptyCard} testID="agent-profiles-empty">
        <Text style={styles.emptyText}>{t("settings.host.agentProfiles.emptyState")}</Text>
        <View style={styles.emptyAction}>
          <Button
            variant="secondary"
            leftIcon={Plus}
            disabled={isOffline}
            onPress={onAddOpen}
            testID="agent-profiles-empty-add-button"
          >
            {t("settings.host.agentProfiles.newProfile")}
          </Button>
        </View>
      </View>
    );
  }
  if (filteredProfiles.length === 0) {
    return (
      <View style={styles.emptyCard} testID="agent-profiles-no-matches">
        <Text style={styles.emptyText}>
          {t("settings.host.agentProfiles.noSearchMatches", { query: searchQuery.trim() })}
        </Text>
      </View>
    );
  }
  return (
    <>
      {rowLayout === "table" ? <RosterTableHeader /> : null}
      {isFiltering ? (
        <View>
          {filteredProfiles.map((profile, index) => (
            <AgentProfileRow
              key={profile.id}
              serverId={serverId}
              profile={profile}
              entries={entries}
              isFirst={index === 0}
              isLast={index === filteredProfiles.length - 1}
              selected={selectedProfileId === profile.id}
              layout={rowLayout}
              reorderable={false}
              disabled={isOffline}
              onEdit={onEditOpen}
              onDuplicate={onDuplicate}
              onRemove={onRemove}
              onMoveUp={onMoveUp}
              onMoveDown={onMoveDown}
              onMoveToTop={onMoveToTop}
            />
          ))}
        </View>
      ) : (
        <DraggableList
          data={filteredProfiles}
          keyExtractor={profileKey}
          renderItem={renderDraggableItem}
          extraData={renderDraggableItem}
          onDragEnd={onDragEnd}
          scrollEnabled={false}
        />
      )}
      <View style={settingsStyles.rowBorder}>
        <SettingsAddRow
          label={t("settings.host.agentProfiles.newProfile")}
          disabled={isOffline}
          onPress={onAddOpen}
          testID="agent-profiles-add-row"
        />
      </View>
    </>
  );
}

function useAgentProfileRosterActions({
  serverId,
  profiles,
  onOpenProfile,
  onProfileRemoved,
}: {
  serverId: string;
  profiles: AgentProfile[] | null | undefined;
  onOpenProfile: (profileId: string) => void;
  onProfileRemoved?: (serverId: string, profileId: string) => void;
}) {
  const actions = useAgentProfileActions(serverId);
  const reportError = useReportAgentProfileWriteError();
  const isFocused = useIsFocused();
  const isMountedRef = useRef(true);
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // A write started from the list has no editor to show why it failed.
  const writeFromList = useCallback(
    async <T,>(write: () => Promise<T>): Promise<T | null> => {
      try {
        return await write();
      } catch (error) {
        reportError(error);
        return null;
      }
    },
    [reportError],
  );

  const handleDragEnd = useCallback(
    (reordered: AgentProfile[]) => {
      const orderedIds = reordered.map((entry) => entry.id);
      void writeFromList(() => actions.reorder(orderedIds));
    },
    [actions, writeFromList],
  );

  const handleMoveUp = useCallback(
    (id: string) => void writeFromList(() => actions.move(id, "up")),
    [actions, writeFromList],
  );
  const handleMoveDown = useCallback(
    (id: string) => void writeFromList(() => actions.move(id, "down")),
    [actions, writeFromList],
  );
  const handleMoveToTop = useCallback(
    (id: string) => void writeFromList(() => actions.move(id, "top")),
    [actions, writeFromList],
  );

  const handleDuplicate = useCallback(
    (id: string) => {
      const duplicate = async () => {
        const copyId = await writeFromList(() => actions.duplicate(id));
        // Only open the copy while this screen is still mounted and in front, so a delayed write
        // cannot reopen Settings after the user navigated away.
        if (copyId !== null && isMountedRef.current && isFocusedRef.current) {
          onOpenProfile(copyId);
        }
      };
      void duplicate();
    },
    [actions, onOpenProfile, writeFromList],
  );

  const handleRemove = useCallback(
    (id: string) => {
      const profile = profiles?.find((entry) => entry.id === id);
      if (!profile) {
        return;
      }
      const remove = async () => {
        if (await actions.confirmRemove(profile)) {
          const removed = await writeFromList(async () => {
            await actions.remove(id);
            return true;
          });
          if (removed) onProfileRemoved?.(serverId, id);
        }
      };
      void remove();
    },
    [actions, onProfileRemoved, profiles, serverId, writeFromList],
  );

  return {
    handleDragEnd,
    handleMoveUp,
    handleMoveDown,
    handleMoveToTop,
    handleDuplicate,
    handleRemove,
  };
}

function RosterBody({
  serverId,
  isConnected,
  isSupported,
  profilesLoaded,
  totalCount,
  searchQuery,
  onSearchChange,
  children,
}: {
  serverId: string;
  isConnected: boolean;
  isSupported: boolean;
  profilesLoaded: boolean;
  totalCount: number;
  searchQuery: string;
  onSearchChange: (text: string) => void;
  children: ReactElement;
}): ReactElement {
  const { t } = useTranslation();
  if ((!isConnected && !profilesLoaded) || (isConnected && !isSupported)) {
    return (
      <AgentProfilesNotice
        message={t(unavailableMessageKey(isConnected))}
        testID="agent-profiles-unavailable"
      />
    );
  }
  return (
    <View style={styles.rosterContainer} testID="agent-profiles-section">
      <HostOfflineConnectionBanner
        serverId={serverId}
        showFallback={!isConnected}
        testID="agent-profiles-offline-banner"
      />
      {totalCount > 0 ? (
        <View style={styles.toolbar}>
          <SearchField
            value={searchQuery}
            onChangeText={onSearchChange}
            placeholder={t("settings.host.agentProfiles.searchPlaceholder")}
            clearAccessibilityLabel={t("settings.host.agentProfiles.clearSearch")}
            testID="agent-profiles-search-input"
            clearTestID="agent-profiles-search-clear"
          />
        </View>
      ) : null}
      <View style={settingsStyles.card} testID="agent-profiles-card">
        {children}
      </View>
    </View>
  );
}

function AgentProfilesList({
  serverId,
  isHostFound,
  isConnected,
  isSupported,
  profiles,
  selectedProfileId,
  onOpenProfile,
  onProfileRemoved,
}: {
  serverId: string;
  isHostFound: boolean;
  isConnected: boolean;
  isSupported: boolean;
  profiles: AgentProfile[] | null;
  selectedProfileId: string | null;
  onOpenProfile: (profileId: string | null) => void;
  onProfileRemoved?: (serverId: string, profileId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const inColumn = useIsSettingsListColumn();
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const [searchQuery, setSearchQuery] = useSettingsSearch(`agent-profiles:${serverId}`);
  const [paneWidth, setPaneWidth] = useState(0);

  const handlePaneLayout = useCallback((event: LayoutChangeEvent) => {
    setPaneWidth(event.nativeEvent.layout.width);
  }, []);

  let rowLayout: AgentProfileRowLayout = "table";
  if (inColumn) {
    rowLayout = "column";
  } else if (isCompact || (paneWidth > 0 && paneWidth < WIDE_ROSTER_MIN_WIDTH)) {
    rowLayout = "stacked";
  }

  const handleAddOpen = useCallback(() => onOpenProfile(null), [onOpenProfile]);

  const {
    handleDragEnd,
    handleMoveUp,
    handleMoveDown,
    handleMoveToTop,
    handleDuplicate,
    handleRemove,
  } = useAgentProfileRosterActions({ serverId, profiles, onOpenProfile, onProfileRemoved });

  const formatFeatureCount = useCallback(
    (count: number) =>
      count === 1
        ? t("settings.host.agentProfiles.featureCountOne", { count })
        : t("settings.host.agentProfiles.featureCount", { count }),
    [t],
  );

  const systemPromptLabel = t("settings.host.agentProfiles.systemPromptLabel");
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isFiltering = normalizedQuery.length > 0;

  const filteredProfiles = useMemo(() => {
    if (!profiles) {
      return [];
    }
    if (!normalizedQuery) {
      return profiles;
    }
    return profiles.filter((profile) =>
      matchesProfileQuery(profile, normalizedQuery, entries, formatFeatureCount, systemPromptLabel),
    );
  }, [entries, formatFeatureCount, normalizedQuery, profiles, systemPromptLabel]);

  const isOffline = !isConnected;
  const totalCount = profiles?.length ?? 0;

  const renderDraggableItem = useCallback(
    ({ item, index, isActive }: DraggableRenderItemInfo<AgentProfile>) => (
      <AgentProfileRow
        serverId={serverId}
        profile={item}
        entries={entries}
        isFirst={index === 0}
        isLast={index === filteredProfiles.length - 1}
        selected={selectedProfileId === item.id}
        dragging={isActive}
        layout={rowLayout}
        reorderable={!isOffline}
        disabled={isOffline}
        onEdit={onOpenProfile}
        onDuplicate={handleDuplicate}
        onRemove={handleRemove}
        onMoveUp={handleMoveUp}
        onMoveDown={handleMoveDown}
        onMoveToTop={handleMoveToTop}
      />
    ),
    [
      entries,
      filteredProfiles.length,
      handleDuplicate,
      handleMoveDown,
      handleMoveToTop,
      handleMoveUp,
      handleRemove,
      isOffline,
      onOpenProfile,
      rowLayout,
      selectedProfileId,
      serverId,
    ],
  );

  if (!isHostFound) {
    return (
      <View testID="agent-profiles-page">
        <AgentProfilesNotice message={t("settings.host.notFound")} />
      </View>
    );
  }

  const profilesLoaded = profiles !== null;

  return (
    <View onLayout={handlePaneLayout} testID="agent-profiles-page">
      <RosterBody
        serverId={serverId}
        isConnected={isConnected}
        isSupported={isSupported}
        profilesLoaded={profilesLoaded}
        totalCount={totalCount}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      >
        <RosterCardContent
          serverId={serverId}
          profilesLoaded={profilesLoaded}
          isOffline={isOffline}
          totalCount={totalCount}
          filteredProfiles={filteredProfiles}
          selectedProfileId={selectedProfileId}
          isFiltering={isFiltering}
          searchQuery={searchQuery}
          rowLayout={rowLayout}
          entries={entries}
          renderDraggableItem={renderDraggableItem}
          onDragEnd={handleDragEnd}
          onAddOpen={handleAddOpen}
          onEditOpen={onOpenProfile}
          onDuplicate={handleDuplicate}
          onRemove={handleRemove}
          onMoveUp={handleMoveUp}
          onMoveDown={handleMoveDown}
          onMoveToTop={handleMoveToTop}
        />
      </RosterBody>
    </View>
  );
}

/**
 * The Settings agent profiles list and item layout: derives host availability once for both the
 * title action ("New profile") and the roster body.
 */
export function AgentProfilesListAndItem({
  serverId,
  selectedProfileId,
  onOpenProfile,
  onProfileRemoved,
  ...layout
}: Omit<
  SettingsListAndItemProps,
  "action" | "description" | "descriptionTestID" | "list" | "listWidth"
> & {
  serverId: string;
  selectedProfileId: string | null;
  onOpenProfile: (profileId: string | null) => void;
  onProfileRemoved: (serverId: string, profileId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isHostFound = useHosts().some((host) => host.serverId === serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { profiles, isSupported } = useAgentProfiles(serverId);
  const canShowRoster =
    isHostFound && (!isConnected || isSupported) && (isConnected || profiles !== null);
  const handleAddProfile = useCallback(() => onOpenProfile(null), [onOpenProfile]);
  const label = t("settings.host.agentProfiles.newProfile");
  const action = useMemo(
    () =>
      canShowRoster
        ? {
            label,
            icon: Plus,
            onPress: handleAddProfile,
            disabled: !isConnected || !profiles,
            testID: "agent-profiles-add-button",
          }
        : undefined,
    [canShowRoster, handleAddProfile, isConnected, label, profiles],
  );
  const list = useMemo(
    () => (
      <AgentProfilesList
        serverId={serverId}
        isHostFound={isHostFound}
        isConnected={isConnected}
        isSupported={isSupported}
        profiles={profiles}
        selectedProfileId={selectedProfileId}
        onOpenProfile={onOpenProfile}
        onProfileRemoved={onProfileRemoved}
      />
    ),
    [
      isConnected,
      isHostFound,
      isSupported,
      onOpenProfile,
      onProfileRemoved,
      profiles,
      selectedProfileId,
      serverId,
    ],
  );
  return (
    <SettingsListAndItem
      {...layout}
      list={list}
      description={t("settings.host.agentProfiles.sectionDescription")}
      descriptionTestID="agent-profiles-description"
      listWidth="wide"
      action={action}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  rosterContainer: {
    gap: theme.spacing[4],
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
  },
  tableHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  tableHeaderColumns: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[4],
  },
  tableHeaderTrailingSpacer: {
    width: ROSTER_TRAILING_WIDTH,
    flexShrink: 0,
  },
  tableHeaderText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  colProfileHeader: {
    width: ROSTER_COL_PROFILE_WIDTH,
    flexShrink: 0,
  },
  colRuntimeHeader: {
    width: ROSTER_COL_RUNTIME_WIDTH,
    flexShrink: 0,
  },
  colNotesHeader: {
    flex: 1,
    minWidth: 0,
  },
  emptyCard: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    gap: theme.spacing[2],
    alignItems: "flex-start",
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  emptyAction: {
    marginTop: theme.spacing[2],
  },
}));
