import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { useNavigation } from "expo-router/react-navigation";
import Plus from "lucide-react-native/icons/plus";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { DraggableList } from "@/components/draggable-list";
import type { DraggableRenderItemInfo } from "@/components/draggable-list.types";
import { PageLayout } from "@/components/page-layout";
import { SettingsAddRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { SearchField } from "@/components/ui/search-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE } from "@/styles/theme";
import { buildAgentProfileTags } from "../internal/profile-summary";
import { useAgentProfiles } from "../internal/use-agent-profiles";
import {
  AgentProfileRow,
  ROSTER_COL_PROFILE_WIDTH,
  ROSTER_COL_RUNTIME_WIDTH,
  ROSTER_TRAILING_WIDTH,
} from "./agent-profile-row";
import { AgentProfilesNotice } from "./agent-profiles-notice";
import { useAgentProfileActions } from "./use-agent-profile-actions";

const ThemedPlus = withUnistyles(Plus);
const addButtonIcon = <ThemedPlus size={ICON_SIZE.sm} uniProps={foregroundIconColorMapping} />;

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
  totalCount,
  filteredProfiles,
  isFiltering,
  searchQuery,
  useCompactRows,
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
  totalCount: number;
  filteredProfiles: AgentProfile[];
  isFiltering: boolean;
  searchQuery: string;
  useCompactRows: boolean;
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
            leftIcon={addButtonIcon}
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
      {!useCompactRows ? <RosterTableHeader /> : null}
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
              compactLayout={useCompactRows}
              reorderable={false}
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
          onDragEnd={onDragEnd}
          scrollEnabled={false}
        />
      )}
      <View style={settingsStyles.rowBorder}>
        <SettingsAddRow
          label={t("settings.host.agentProfiles.newProfile")}
          onPress={onAddOpen}
          testID="agent-profiles-add-row"
        />
      </View>
    </>
  );
}

/** Changes to the list made from a row: reorder, copy and remove. */
function useAgentProfileRowActions(serverId: string, onOpenProfile: (profileId: string) => void) {
  const navigation = useNavigation();
  const { profiles, mutateProfiles } = useAgentProfiles(serverId);
  const actions = useAgentProfileActions(mutateProfiles);
  const { write } = actions;

  const handleDragEnd = useCallback(
    (reordered: AgentProfile[]) => {
      const orderedIds = reordered.map((entry) => entry.id);
      void write((current) => {
        const byId = new Map(current.map((entry) => [entry.id, entry]));
        const next: AgentProfile[] = [];
        for (const id of orderedIds) {
          const entry = byId.get(id);
          if (entry) {
            next.push(entry);
            byId.delete(id);
          }
        }
        for (const remaining of byId.values()) {
          next.push(remaining);
        }
        return next;
      });
    },
    [write],
  );

  const reorderByOffset = useCallback(
    (id: string, offset: -1 | 1) => {
      void write((current) => {
        const index = current.findIndex((entry) => entry.id === id);
        const target = index + offset;
        if (index < 0 || target < 0 || target >= current.length) {
          return null;
        }
        const next = [...current];
        const [item] = next.splice(index, 1);
        next.splice(target, 0, item);
        return next;
      });
    },
    [write],
  );

  const handleMoveUp = useCallback((id: string) => reorderByOffset(id, -1), [reorderByOffset]);
  const handleMoveDown = useCallback((id: string) => reorderByOffset(id, 1), [reorderByOffset]);

  const handleMoveToTop = useCallback(
    (id: string) => {
      void write((current) => {
        const index = current.findIndex((entry) => entry.id === id);
        if (index <= 0) {
          return null;
        }
        const next = [...current];
        const [item] = next.splice(index, 1);
        next.unshift(item);
        return next;
      });
    },
    [write],
  );

  const handleDuplicate = useCallback(
    (id: string) => {
      const duplicate = async () => {
        const copyId = await actions.duplicate(id);
        // Open the copy unless the user went elsewhere while it was being written.
        if (copyId && navigation.isFocused()) onOpenProfile(copyId);
      };
      void duplicate();
    },
    [actions, navigation, onOpenProfile],
  );

  const handleRemove = useCallback(
    (id: string) => {
      const profile = profiles?.find((entry) => entry.id === id);
      if (profile) {
        void actions.remove(profile);
      }
    },
    [actions, profiles],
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
  isAvailable,
  isConnected,
  totalCount,
  searchQuery,
  onSearchChange,
  children,
}: {
  isAvailable: boolean;
  isConnected: boolean;
  totalCount: number;
  searchQuery: string;
  onSearchChange: (text: string) => void;
  children: ReactElement;
}): ReactElement {
  const { t } = useTranslation();
  if (!isAvailable) {
    return (
      <AgentProfilesNotice
        message={
          isConnected
            ? t("settings.host.agentProfiles.unsupported")
            : t("settings.host.agentProfiles.unavailable")
        }
        testID="agent-profiles-unavailable"
      />
    );
  }
  return (
    <View style={styles.rosterContainer} testID="agent-profiles-section">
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

/** Dedicated Host → Agent profiles page: the list of profiles, each of which opens on its page. */
export function AgentProfilesPage({
  serverId,
  onBack,
  onOpenProfile,
}: {
  serverId: string;
  onBack?: () => void;
  /** Opens a profile's page, or the page for a new one when given null. */
  onOpenProfile: (profileId: string | null) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { profiles, isSupported } = useAgentProfiles(serverId);
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const [searchQuery, setSearchQuery] = useState("");
  const [paneWidth, setPaneWidth] = useState(0);

  const handlePaneLayout = useCallback((event: LayoutChangeEvent) => {
    setPaneWidth(event.nativeEvent.layout.width);
  }, []);
  const useCompactRows = isCompact || (paneWidth > 0 && paneWidth < WIDE_ROSTER_MIN_WIDTH);

  const handleAddOpen = useCallback(() => onOpenProfile(null), [onOpenProfile]);

  const {
    handleDragEnd,
    handleMoveUp,
    handleMoveDown,
    handleMoveToTop,
    handleDuplicate,
    handleRemove,
  } = useAgentProfileRowActions(serverId, onOpenProfile);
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

  const totalCount = profiles?.length ?? 0;

  const renderDraggableItem = useCallback(
    ({ item, index, isActive }: DraggableRenderItemInfo<AgentProfile>) => (
      <AgentProfileRow
        serverId={serverId}
        profile={item}
        entries={entries}
        isFirst={index === 0}
        isLast={index === filteredProfiles.length - 1}
        dragging={isActive}
        compactLayout={useCompactRows}
        reorderable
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
      onOpenProfile,
      serverId,
      useCompactRows,
    ],
  );

  const isAvailable = isConnected && isSupported;

  const headerActions = useMemo(() => {
    if (!isAvailable) {
      return null;
    }
    return (
      <Button
        variant="secondary"
        leftIcon={addButtonIcon}
        onPress={handleAddOpen}
        disabled={!profiles}
        accessibilityLabel={t("settings.host.agentProfiles.addProfileTitle")}
        testID="agent-profiles-add-button"
      >
        {t("settings.host.agentProfiles.newProfile")}
      </Button>
    );
  }, [handleAddOpen, isAvailable, profiles, t]);

  return (
    <View style={styles.pane} onLayout={handlePaneLayout} testID="agent-profiles-page">
      <PageLayout
        title={t("settings.host.agentProfiles.sectionTitle")}
        description={t("settings.host.agentProfiles.sectionDescription")}
        onBack={onBack}
        actions={headerActions}
        width="wide"
        titleTestID="settings-detail-header-title"
        descriptionTestID="agent-profiles-description"
        testID="settings-detail-scroll-body"
      >
        <RosterBody
          isAvailable={isAvailable}
          isConnected={isConnected}
          totalCount={totalCount}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
        >
          <RosterCardContent
            serverId={serverId}
            profilesLoaded={Boolean(profiles)}
            totalCount={totalCount}
            filteredProfiles={filteredProfiles}
            isFiltering={isFiltering}
            searchQuery={searchQuery}
            useCompactRows={useCompactRows}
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
      </PageLayout>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  pane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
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
