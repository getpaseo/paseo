import React, { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import {
  queryOptions,
  useMutation,
  useQueries,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type {
  DaemonClient,
  FetchRecentProviderSessionEntry,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import Inbox from "lucide-react-native/icons/inbox";
import Layers from "lucide-react-native/icons/layers";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderIconButton,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { CheckboxRow } from "@/components/ui/checkbox";
import {
  runImportBatch,
  type ImportBatchResult,
  type ImportBatchTarget,
} from "@/components/import-session-batch";
import { ImportSessionList } from "@/components/import-session-list";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Combobox, ComboboxItem, type ComboboxOption } from "@/components/ui/combobox";
import { useProviderIcon, useProviderIcons } from "@/components/provider-icons";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostProjects } from "@/projects/host-projects";
import { useHostFeature } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import { i18n } from "@/i18n/i18next";
import {
  aggregateSessionEntries,
  ALL_FILTER_VALUE,
  buildProviderLabelMap,
  collectProviderErrorRows,
  computeEmptyState,
  type DirectoryProject,
  formatDirectoryLabel,
  getPromptPreview,
  getSessionRowKey,
  getSessionTitle,
  hasMoreSessions,
  resolveDirectoryLabel,
  nextPageLimit,
  PER_PROVIDER_LIMIT,
  previousPageLimit,
  type ProviderErrorRow,
  type SessionsListing,
  resolveImportTarget,
  resolveProvidersToFetch,
  requiresImportSessionsHostUpgrade,
  sumFilteredAlreadyImportedCount,
} from "@/components/import-session-sheet-view-model";

const IMPORT_SHEET_SNAP_POINTS = ["70%", "92%"];
const DISABLED_ACCESSIBILITY_STATE = { disabled: true };
/** Long enough that a typed word is one request, short enough to feel live. */
const SEARCH_DEBOUNCE_MS = 200;

type RecentProviderSessionsClient = Pick<
  DaemonClient,
  "fetchRecentProviderSessions" | "importAgent"
>;

type ImportedAgent = Awaited<ReturnType<RecentProviderSessionsClient["importAgent"]>>;

interface ImportSessionSheetProps {
  visible: boolean;
  client: RecentProviderSessionsClient | null;
  serverId: string | null;
  cwd?: string | null;
  workspaceId?: string | null;
  /** Each import gets a fresh workspace instead of joining the one open at its directory. */
  newWorkspace?: boolean;
  onClose: () => void;
  /** The agent belongs to the workspace the sheet was opened from; open it here. */
  onImportedAgent?: (agentId: string) => void;
  /** The agent belongs to its own workspace; open that workspace and navigate. */
  onImported?: (agent: ImportedAgent) => void;
}

type SessionsQueryKey = ReadonlyArray<string | number | null>;

function buildSessionsQueryRoot(serverId: string | null, cwd: string | null) {
  return ["recent-provider-sessions", serverId, cwd] as const;
}

function buildSessionsQueryKey(input: {
  serverId: string | null;
  cwd: string | null;
  query: string;
  limit: number;
  provider?: string;
}): SessionsQueryKey {
  return [
    ...buildSessionsQueryRoot(input.serverId, input.cwd),
    input.query,
    input.limit,
    ...(input.provider === undefined ? [] : [input.provider]),
  ];
}

function buildSessionsQueriesConfig(args: {
  queryClient: QueryClient;
  providersToFetch: AgentProvider[] | null;
  visible: boolean;
  client: RecentProviderSessionsClient | null;
  serverId: string | null;
  cwd: string | null;
  query: string;
  limit: number;
  hostDisconnectedMessage?: string;
}) {
  const { queryClient, providersToFetch, visible, client, serverId, cwd, query, limit } = args;
  const { hostDisconnectedMessage } = args;
  if (providersToFetch === null) return [];
  const enabled = visible && Boolean(client);
  const previousLimit = previousPageLimit(limit);
  const defaultStaleTime = queryClient.getDefaultOptions().queries?.staleTime;
  return providersToFetch.map((provider) => {
    const queryKey = buildSessionsQueryKey({ serverId, cwd, query, limit, provider });
    return queryOptions({
      queryKey,
      enabled,
      // Let the user retry a failed listing without an automatic retry loop.
      retry: false,
      // An import can invalidate an inactive host. Refresh its listing when observed again.
      refetchOnMount: true,
      // While Load more fetches the next page, keep showing the page it grew from. React Query's
      // keepPreviousData cannot do this here: useQueries gives a changed key a new observer, which
      // has no previous data, so the rows would vanish and the list would remount at the top.
      placeholderData: () => {
        if (previousLimit === null) return undefined;
        const previous = queryClient.getQueryData<SessionsListing>(
          buildSessionsQueryKey({ serverId, cwd, query, limit: previousLimit, provider }),
        );
        return previous?.response ? { response: previous.response, requestError: null } : undefined;
      },
      // Refetch failed listings when the sheet reopens.
      staleTime: (listingQuery) => {
        if (listingQuery.state.data?.requestError != null) return 0;
        if (typeof defaultStaleTime !== "function") return defaultStaleTime ?? 0;
        const cachedQuery = queryClient.getQueryCache().get(listingQuery.queryHash);
        return cachedQuery ? defaultStaleTime(cachedQuery) : 0;
      },
      queryFn: async (): Promise<SessionsListing> => {
        try {
          if (!client) {
            throw new Error(
              hostDisconnectedMessage ?? i18n.t("workspace.terminal.hostDisconnected"),
            );
          }
          const response = await client.fetchRecentProviderSessions({
            ...(cwd ? { cwd } : {}),
            providers: [provider],
            limit,
            ...(query ? { query } : {}),
          });
          return { response, requestError: null };
        } catch (error) {
          // Cache the last outcome so a new fetch cannot clear the error row.
          return {
            response: queryClient.getQueryData<SessionsListing>(queryKey)?.response,
            requestError: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
  });
}

interface SheetStatusMessagesProps {
  isClientReady: boolean;
  isSnapshotUnsupported: boolean;
  hasNoImportableProviders: boolean;
  isLoadingSessions: boolean;
  hasRows: boolean;
  importErrored: boolean;
}

function SheetStatusMessages({
  isClientReady,
  isSnapshotUnsupported,
  hasNoImportableProviders,
  isLoadingSessions,
  hasRows,
  importErrored,
}: SheetStatusMessagesProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  if (!isClientReady) {
    return <Text style={styles.statusText}>{t("importSession.status.connectHost")}</Text>;
  }
  if (isSnapshotUnsupported) {
    return <Text style={styles.statusText}>{t("importSession.status.updateHost")}</Text>;
  }
  return (
    <>
      {hasNoImportableProviders ? (
        <Text style={styles.statusText}>{t("importSession.status.noProviders")}</Text>
      ) : null}
      {isLoadingSessions && !hasRows ? (
        <View style={styles.statusRow}>
          <LoadingSpinner color={theme.colors.foregroundMuted} />
          <Text style={styles.statusText}>{t("importSession.status.loading")}</Text>
        </View>
      ) : null}
      {importErrored ? (
        <Text style={styles.statusText}>{t("importSession.status.failedImport")}</Text>
      ) : null}
    </>
  );
}

function ProviderErrorBanner({
  rows,
  onRetry,
}: {
  rows: ReadonlyArray<ProviderErrorRow>;
  onRetry: (provider: string) => void;
}) {
  return (
    <View style={styles.errorBanner} testID="import-session-provider-errors">
      {rows.map((row) => (
        <ProviderErrorBannerRow key={row.provider} row={row} onRetry={onRetry} />
      ))}
    </View>
  );
}

function ProviderErrorBannerRow({
  row,
  onRetry,
}: {
  row: ProviderErrorRow;
  onRetry: (provider: string) => void;
}) {
  const { t } = useTranslation();
  const handleRetry = useCallback(() => onRetry(row.provider), [onRetry, row.provider]);
  return (
    <View style={styles.errorRow}>
      <View style={styles.errorContent}>
        <Text style={styles.errorText}>
          {t("importSession.status.failedProvider", { provider: row.label })}
        </Text>
        {row.message ? (
          <Text style={styles.errorDetail} selectable>
            {row.message}
          </Text>
        ) : null}
      </View>
      <Button
        variant="ghost"
        size="sm"
        onPress={handleRetry}
        loading={row.retrying}
        testID={`import-session-retry-${row.provider}`}
      >
        {t("common.actions.retry")}
      </Button>
    </View>
  );
}

function ScopeSubtitle({
  hostLabel,
  isScoped,
  onShowAll,
  disabled,
}: {
  hostLabel: string;
  isScoped: boolean;
  onShowAll: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.subtitleRow}>
      <Text style={styles.subtitleText} numberOfLines={1} testID="import-session-scope">
        {isScoped
          ? t("importSession.scope.workspace")
          : t("importSession.scope.host", { host: hostLabel })}
      </Text>
      {isScoped ? (
        <Button
          variant="ghost"
          size="sm"
          onPress={onShowAll}
          disabled={disabled}
          testID="import-session-show-all"
          style={styles.subtitleAction}
        >
          {t("importSession.actions.showAll")}
        </Button>
      ) : null}
    </View>
  );
}

function SheetEmptyState({ title }: { title: string }) {
  const { theme } = useUnistyles();
  return (
    <View style={styles.emptyState} testID="import-session-empty-state">
      <View style={styles.emptyStateIcon}>
        <Inbox size={theme.iconSize.lg} color={theme.colors.foregroundMuted} />
      </View>
      <Text style={styles.emptyStateTitle}>{title}</Text>
    </View>
  );
}

function BatchResult({
  result,
  providerLabels,
  disabled,
  onRetry,
}: {
  result: ImportBatchResult;
  providerLabels: ReadonlyMap<string, string>;
  disabled: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const failedCount = result.failedEntries.length + result.failedProviders.length;
  const item = result.failedEntries[0];
  const listing = result.failedProviders[0];
  let detail: string | null = null;
  if (item) {
    detail = `${getSessionTitle(item.entry)}: ${item.message}`;
  } else if (listing) {
    const label = t("importSession.status.failedProvider", {
      provider: providerLabels.get(listing.provider) ?? listing.provider,
    });
    detail = listing.message ? `${label}: ${listing.message}` : label;
  }
  return (
    <>
      <View style={styles.errorContent} accessibilityLiveRegion="polite">
        <Text style={styles.statusText}>
          {t("importSession.batch.imported", { count: result.imported })}
        </Text>
        {failedCount > 0 ? (
          <>
            <Text style={styles.errorText}>
              {t("importSession.batch.failed", { count: failedCount })}
            </Text>
            <Text style={styles.errorDetail} numberOfLines={2} selectable>
              {detail}
            </Text>
          </>
        ) : null}
      </View>
      {failedCount > 0 ? (
        <Button onPress={onRetry} disabled={disabled} testID="import-session-retry-batch">
          {t("common.actions.retry")}
        </Button>
      ) : null}
    </>
  );
}

function ImportSessionSheetRow({
  serverId,
  entry,
  disabled,
  importing,
  folder,
  checked,
  onToggle,
  onImportSession,
}: {
  serverId: string | null;
  entry: FetchRecentProviderSessionEntry;
  disabled: boolean;
  importing: boolean;
  /** The row's directory, shown only when rows can come from more than one. */
  folder: string | null;
  checked: boolean;
  onToggle: (key: string) => void;
  onImportSession: (entry: FetchRecentProviderSessionEntry) => void;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const title = getSessionTitle(entry);
  const promptPreview = getPromptPreview(entry);
  const ProviderIcon = useProviderIcon(entry.providerId, serverId);
  const accessibilityState = useMemo(
    () => (disabled ? DISABLED_ACCESSIBILITY_STATE : undefined),
    [disabled],
  );
  const handlePress = useCallback(() => {
    onImportSession(entry);
  }, [entry, onImportSession]);
  const handleToggle = useCallback(() => onToggle(getSessionRowKey(entry)), [entry, onToggle]);
  const pressableStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.row,
      Boolean(hovered) && styles.rowHovered,
      pressed && styles.rowPressed,
    ],
    [],
  );

  return (
    <View style={styles.selectableRow}>
      <CheckboxRow
        checked={checked}
        disabled={disabled}
        onToggle={handleToggle}
        accessibilityLabel={title}
        testID={`import-session-check-${entry.providerId}-${entry.providerHandleId}`}
        style={styles.checkbox}
      >
        {null}
      </CheckboxRow>
      <Pressable
        disabled={disabled}
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
        style={pressableStyle}
        testID={`import-session-session-${entry.providerId}-${entry.providerHandleId}`}
      >
        <View style={styles.rowIconWrap}>
          <ProviderIcon size={theme.iconSize.md} color={theme.colors.foregroundMuted} />
        </View>
        <View style={styles.rowContent}>
          <View style={styles.rowHeader}>
            <Text style={styles.rowTitle} numberOfLines={1}>
              {title}
            </Text>
            {importing ? (
              <Text style={styles.rowMeta}>{t("importSession.row.importing")}</Text>
            ) : (
              <ImportSessionActivityTime date={entry.lastActivityAt} />
            )}
          </View>
          <Text style={styles.rowPreview} numberOfLines={2}>
            {promptPreview}
          </Text>
          {folder ? (
            <Text
              style={styles.rowFolder}
              numberOfLines={1}
              testID={`import-session-row-folder-${entry.providerId}-${entry.providerHandleId}`}
            >
              {folder}
            </Text>
          ) : null}
        </View>
      </Pressable>
    </View>
  );
}

function ImportSessionActivityTime({ date }: { date: string }) {
  const label = useTimeAgo(new Date(date));
  return <Text style={styles.rowMeta}>{label}</Text>;
}

function hasListHeader(
  input: SheetStatusMessagesProps & {
    showToolbar: boolean;
    hasProviderErrors: boolean;
  },
): boolean {
  return (
    input.showToolbar ||
    !input.isClientReady ||
    input.isSnapshotUnsupported ||
    input.hasNoImportableProviders ||
    input.isLoadingSessions ||
    input.importErrored ||
    input.hasProviderErrors
  );
}

function SessionRows({
  visible,
  onClose,
  header,
  listHeader,
  listFooter,
  footer,
  serverId,
  entries,
  disabled,
  importingSessionKey,
  resolveFolder,
  selectedKeys,
  onToggle,
  onImportSession,
}: {
  visible: boolean;
  onClose: () => void;
  header: SheetHeader;
  listHeader: ReactNode;
  listFooter: ReactNode;
  footer: ReactNode;
  serverId: string | null;
  entries: ReadonlyArray<FetchRecentProviderSessionEntry>;
  disabled: boolean;
  importingSessionKey: string | null;
  resolveFolder: (entry: FetchRecentProviderSessionEntry) => string | null;
  selectedKeys: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onImportSession: (entry: FetchRecentProviderSessionEntry) => void;
}) {
  // Keep short results content-sized; only long lists need a bounded viewport.
  const virtualized = ImportSessionList !== null && entries.length > 8;
  const renderSessionRow = useCallback(
    (entry: FetchRecentProviderSessionEntry) => (
      <ImportSessionSheetRow
        key={getSessionRowKey(entry)}
        serverId={serverId}
        entry={entry}
        disabled={disabled}
        importing={importingSessionKey === getSessionRowKey(entry)}
        folder={resolveFolder(entry)}
        checked={selectedKeys.has(getSessionRowKey(entry))}
        onToggle={onToggle}
        onImportSession={onImportSession}
      />
    ),
    [
      serverId,
      disabled,
      importingSessionKey,
      resolveFolder,
      selectedKeys,
      onToggle,
      onImportSession,
    ],
  );
  const renderItem = useCallback(
    (item: FetchRecentProviderSessionEntry) => (
      <View style={styles.listRow}>{renderSessionRow(item)}</View>
    ),
    [renderSessionRow],
  );
  const virtualHeader = useMemo(
    () => (listHeader ? <View style={styles.listHeader}>{listHeader}</View> : null),
    [listHeader],
  );
  const virtualFooter = useMemo(
    () => <View style={styles.listFooter}>{listFooter}</View>,
    [listFooter],
  );

  return (
    <AdaptiveModalSheet
      visible={visible}
      onClose={onClose}
      header={header}
      footer={footer}
      testID="import-session-sheet"
      desktopMaxWidth={560}
      desktopHeight={virtualized ? "85%" : undefined}
      snapPoints={IMPORT_SHEET_SNAP_POINTS}
      scrollable={!virtualized}
      contentStyle={virtualized ? styles.listBody : undefined}
    >
      {ImportSessionList && virtualized ? (
        <View style={styles.list}>
          <ImportSessionList
            data={entries}
            keyExtractor={getSessionRowKey}
            renderItem={renderItem}
            header={virtualHeader}
            footer={virtualFooter}
          />
        </View>
      ) : (
        <>
          {listHeader}
          {entries.length > 0 ? (
            <View style={styles.smallList}>{entries.map(renderSessionRow)}</View>
          ) : null}
          {listFooter}
        </>
      )}
    </AdaptiveModalSheet>
  );
}

export function ImportSessionSheet({
  visible,
  client,
  serverId,
  cwd,
  workspaceId,
  newWorkspace = false,
  onClose,
  onImportedAgent,
  onImported,
}: ImportSessionSheetProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { theme } = useUnistyles();

  // "Show all" widens a workspace-scoped sheet to the whole host. The sheet's own
  // `cwd` stays the scope it was opened with, because that is what decides where
  // an imported agent lands.
  const [isShowingAllDirectories, setIsShowingAllDirectories] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string>(ALL_FILTER_VALUE);

  const scopeCwd = isShowingAllDirectories ? null : (cwd ?? null);
  const supportsSearch = useHostFeature(serverId, "importSessionSearch");
  const query = useDebouncedValue(supportsSearch ? searchInput : "", SEARCH_DEBOUNCE_MS).trim();

  useEffect(() => {
    if (visible) return;
    setIsShowingAllDirectories(false);
    setSearchInput("");
  }, [visible]);

  const [page, setPage] = useState({ cwd: scopeCwd, query, limit: PER_PROVIDER_LIMIT });
  let pageLimit = page.limit;
  const pageScopeChanged = page.cwd !== scopeCwd || page.query !== query;
  // Reset before React Query observes the new scope. An effect starts a request
  // at the previous scope's larger limit before resetting it to page one.
  if (pageScopeChanged) {
    pageLimit = PER_PROVIDER_LIMIT;
    setPage({ cwd: scopeCwd, query, limit: PER_PROVIDER_LIMIT });
  }

  const { entries: snapshotEntries, supportsSnapshot } = useProvidersSnapshot(serverId, {
    cwd: scopeCwd,
    enabled: visible,
  });
  const supportsWorkspaceTarget = useHostFeature(serverId, "importSessionWorkspaceTarget");
  const requiresHostUpgrade = requiresImportSessionsHostUpgrade({
    supportsSnapshot,
    workspaceId,
    supportsWorkspaceTarget,
  });

  const providersToFetch = useMemo(
    () => (requiresHostUpgrade ? null : resolveProvidersToFetch(supportsSnapshot, snapshotEntries)),
    [requiresHostUpgrade, supportsSnapshot, snapshotEntries],
  );

  const providerLabelById = useMemo(
    () => buildProviderLabelMap(snapshotEntries),
    [snapshotEntries],
  );

  const sessionsQueryRoot = useMemo(
    () => buildSessionsQueryRoot(serverId, scopeCwd),
    [serverId, scopeCwd],
  );

  const queriesConfig = useMemo(
    () =>
      buildSessionsQueriesConfig({
        queryClient,
        providersToFetch,
        visible,
        client,
        serverId,
        cwd: scopeCwd,
        query,
        limit: pageLimit,
        hostDisconnectedMessage: t("workspace.terminal.hostDisconnected"),
      }),
    [queryClient, providersToFetch, visible, client, serverId, scopeCwd, query, pageLimit, t],
  );

  const queries = useQueries({ queries: queriesConfig });

  const aggregatedEntries = useMemo(() => aggregateSessionEntries(queries), [queries]);
  const totalAlreadyImportedCount = useMemo(
    () => sumFilteredAlreadyImportedCount(queries),
    [queries],
  );

  const filterProviders = useMemo(() => [...(providersToFetch ?? [])].sort(), [providersToFetch]);
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const filterAnchorRef = useRef<View>(null);

  useEffect(() => {
    if (
      !visible ||
      (selectedProvider !== ALL_FILTER_VALUE && !filterProviders.includes(selectedProvider))
    ) {
      setSelectedProvider(ALL_FILTER_VALUE);
    }
  }, [visible, filterProviders, selectedProvider]);

  const visibleEntries = useMemo(() => {
    if (selectedProvider === ALL_FILTER_VALUE) return aggregatedEntries;
    return aggregatedEntries.filter((entry) => entry.providerId === selectedProvider);
  }, [aggregatedEntries, selectedProvider]);

  const projectServerIds = useMemo(() => (serverId ? [serverId] : []), [serverId]);
  const hostProjects = useHostProjects(projectServerIds);
  const directoryProjects = useMemo<DirectoryProject[]>(
    () =>
      hostProjects.map((project) => ({
        rootPath: project.iconWorkingDir,
        name: project.projectName,
      })),
    [hostProjects],
  );

  // A scoped sheet only lists one directory, so naming it on every row is noise.
  const showRowFolders = scopeCwd === null;
  const resolveFolder = useCallback(
    (entry: FetchRecentProviderSessionEntry) =>
      showRowFolders
        ? formatDirectoryLabel(resolveDirectoryLabel(entry.cwd, directoryProjects))
        : null,
    [showRowFolders, directoryProjects],
  );

  const filterComboboxOptions = useMemo<ComboboxOption[]>(
    () => [
      { id: ALL_FILTER_VALUE, label: t("importSession.filters.all") },
      ...filterProviders.map((provider) => ({
        id: provider,
        label: providerLabelById.get(provider) ?? provider,
      })),
    ],
    [filterProviders, providerLabelById, t],
  );

  const selectedProviderLabel = useMemo(
    () =>
      filterComboboxOptions.find((opt) => opt.id === selectedProvider)?.label ??
      t("importSession.filters.all"),
    [filterComboboxOptions, selectedProvider, t],
  );

  const handleFilterOpen = useCallback(() => setIsFilterOpen(true), []);

  const filterTriggerStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.filterTrigger,
      Boolean(hovered) && styles.filterTriggerHovered,
      pressed && styles.filterTriggerPressed,
    ],
    [],
  );

  const handleFilterSelect = useCallback((id: string) => {
    setSelectedProvider(id);
    setIsFilterOpen(false);
  }, []);

  const getProviderIcon = useProviderIcons(serverId);
  const SelectedProviderIcon = useProviderIcon(selectedProvider, serverId);
  const filterOptionIcons = useMemo(() => {
    const map = new Map<string, React.ReactNode>();
    map.set(ALL_FILTER_VALUE, <Layers size={14} color={theme.colors.foregroundMuted} />);
    for (const provider of filterProviders) {
      const ProviderIcon = getProviderIcon(provider);
      map.set(provider, <ProviderIcon size={14} color={theme.colors.foregroundMuted} />);
    }
    return map;
  }, [filterProviders, getProviderIcon, theme.colors.foregroundMuted]);

  const renderFilterOption = useCallback(
    ({
      option,
      selected,
      active,
      onPress,
    }: {
      option: ComboboxOption;
      selected: boolean;
      active: boolean;
      onPress: () => void;
    }) => (
      <ComboboxItem
        label={option.label}
        selected={selected}
        active={active}
        onPress={onPress}
        leadingSlot={filterOptionIcons.get(option.id)}
      />
    ),
    [filterOptionIcons],
  );

  const importOne = async (entry: FetchRecentProviderSessionEntry) => {
    if (!client) {
      throw new Error(t("workspace.terminal.hostDisconnected"));
    }
    if (!entry.cwd) {
      throw new Error("Session is missing a working directory");
    }
    const target = resolveImportTarget({
      entryCwd: entry.cwd,
      workspaceCwd: cwd,
      workspaceId,
      isScopedListing: scopeCwd !== null,
      newWorkspace,
    });
    const agent = await client.importAgent({
      providerId: entry.providerId,
      providerHandleId: entry.providerHandleId,
      cwd: entry.cwd,
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      ...(target.newWorkspace ? { newWorkspace: true } : {}),
    });
    return { agent, crossWorkspace: target.crossWorkspace };
  };

  const importMutation = useMutation({
    mutationFn: async (entry: FetchRecentProviderSessionEntry) => {
      const { agent, crossWorkspace } = await importOne(entry);
      // A pending import keeps the listing and navigation from the host it was sent to.
      void queryClient.invalidateQueries({
        queryKey: sessionsQueryRoot,
        refetchType: "none",
      });
      onClose();
      if (crossWorkspace) {
        onImported?.(agent);
      } else {
        onImportedAgent?.(agent.id);
      }
    },
  });

  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const selectedEntries = useMemo(
    () => visibleEntries.filter((entry) => selectedKeys.has(getSessionRowKey(entry))),
    [visibleEntries, selectedKeys],
  );
  const [completed, setCompleted] = useState(0);
  const activeBatch = useRef<AbortController | null>(null);
  const batchMutation = useMutation({
    mutationFn: async (target: ImportBatchTarget & { signal: AbortSignal }) => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const result = await runImportBatch({
        ...target,
        client,
        cwd: scopeCwd,
        query,
        importOne,
        onProgress: setCompleted,
      });
      void queryClient.invalidateQueries({ queryKey: ["recent-provider-sessions", serverId] });
      return target.signal.aborted ? null : result;
    },
    onSettled: (_data, _error, target) => {
      if (activeBatch.current?.signal === target.signal) activeBatch.current = null;
    },
  });
  const { reset: resetBatch, mutate: importBatch } = batchMutation;
  const { reset: resetSingle } = importMutation;
  const isImporting = importMutation.isPending || batchMutation.isPending;
  const searchPending = supportsSearch && searchInput.trim() !== query;
  const importDisabled = !client || isImporting || searchPending;
  const importingSessionKey = importMutation.isPending
    ? getSessionRowKey(importMutation.variables)
    : null;

  useEffect(() => {
    setSelectedKeys(new Set());
    // Closing stops queued work, but the host may still be importing one row.
    if (!activeBatch.current) resetBatch();
    return () => {
      activeBatch.current?.abort();
    };
  }, [visible, serverId, workspaceId, scopeCwd, selectedProvider, searchInput, resetBatch]);

  const handleToggle = useCallback(
    (key: string) => {
      resetBatch();
      setSelectedKeys((current) => {
        const next = new Set(current);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [resetBatch],
  );

  const startBatch = useCallback(
    (target: ImportBatchTarget) => {
      if (activeBatch.current) return;
      const controller = new AbortController();
      activeBatch.current = controller;
      resetSingle();
      setCompleted(0);
      setSelectedKeys(new Set());
      importBatch({ ...target, signal: controller.signal });
    },
    [importBatch, resetSingle],
  );

  const handleImportAll = useCallback(() => {
    startBatch({
      entries: [],
      providers: selectedProvider === ALL_FILTER_VALUE ? filterProviders : [selectedProvider],
    });
  }, [startBatch, selectedProvider, filterProviders]);

  const handleImportSelected = useCallback(() => {
    startBatch({ entries: selectedEntries, providers: [] });
  }, [startBatch, selectedEntries]);

  const result = batchMutation.data;
  const handleRetryBatch = useCallback(() => {
    if (!result) return;
    startBatch({
      entries: result.failedEntries.map(({ entry }) => entry),
      providers: result.failedProviders.map(({ provider }) => provider),
      previousImports: result.importedKeys,
    });
  }, [result, startBatch]);

  const handleImportSession = useCallback(
    (entry: FetchRecentProviderSessionEntry) => {
      importMutation.mutate(entry);
    },
    [importMutation],
  );

  const providerErrorRows = useMemo(
    () => collectProviderErrorRows(providersToFetch, queries, providerLabelById),
    [queries, providersToFetch, providerLabelById],
  );

  // Every query settles, errors included, so this stops turning (#2512).
  const isRefreshing = queries.some((providerQuery) => providerQuery.isFetching);

  const handleRefresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: sessionsQueryRoot });
  }, [queryClient, sessionsQueryRoot]);

  const handleRetryProvider = useCallback(
    (provider: string) => {
      void queryClient.refetchQueries({
        queryKey: buildSessionsQueryKey({
          serverId,
          cwd: scopeCwd,
          query,
          limit: pageLimit,
          provider,
        }),
      });
    },
    [pageLimit, query, queryClient, scopeCwd, serverId],
  );

  const handleShowAll = useCallback(() => setIsShowingAllDirectories(true), []);
  const handleLoadMore = useCallback(() => {
    setPage((current) => ({ ...current, limit: nextPageLimit(current.limit) }));
  }, []);

  const hosts = useHosts();
  const hostLabel = useMemo(
    () => hosts.find((host) => host.serverId === serverId)?.label ?? serverId ?? "",
    [hosts, serverId],
  );

  const header = useMemo<SheetHeader>(
    () => ({
      title: t("importSession.title"),
      subtitle: (
        <ScopeSubtitle
          hostLabel={hostLabel}
          isScoped={scopeCwd !== null}
          onShowAll={handleShowAll}
          disabled={isImporting}
        />
      ),
      ...(supportsSearch
        ? {
            search: {
              onChange: setSearchInput,
              editable: !isImporting,
              placeholder: t("importSession.searchPlaceholder"),
              // The compact sheet keeps its content mounted while hidden, so the
              // field has to be told to drop the text the state already dropped.
              resetKey: visible ? "open" : "closed",
              testID: "import-session-search",
            },
          }
        : {}),
      actions: (
        <SheetHeaderIconButton
          icon={RotateCw}
          label={t("importSession.actions.refresh")}
          onPress={handleRefresh}
          busy={isRefreshing}
          disabled={isImporting}
          testID="import-session-refresh"
        />
      ),
    }),
    [
      handleRefresh,
      handleShowAll,
      hostLabel,
      isRefreshing,
      isImporting,
      scopeCwd,
      supportsSearch,
      t,
      visible,
    ],
  );

  const isSnapshotUnsupported = requiresHostUpgrade;
  const isWaitingForSnapshot = supportsSnapshot && snapshotEntries === undefined;
  const hasNoImportableProviders = providersToFetch !== null && providersToFetch.length === 0;
  const isQueryingProviders = queries.length > 0;
  const isLoadingSessions =
    isWaitingForSnapshot ||
    (isQueryingProviders &&
      queries.some((providerQuery) => providerQuery.isLoading || providerQuery.isPending));
  const allQueriesErrored =
    isQueryingProviders &&
    queries.every((providerQuery) => providerQuery.data?.requestError != null);
  const allQueriesSettled =
    isQueryingProviders &&
    queries.every((providerQuery) => !providerQuery.isLoading && !providerQuery.isPending);
  const { showEmptyState, emptyStateTitle } = computeEmptyState({
    isLoadingSessions,
    allQueriesErrored,
    isQueryingProviders,
    allQueriesSettled,
    selectedProvider,
    hasQuery: query.length > 0,
    aggregatedCount: aggregatedEntries.length,
    visibleCount: visibleEntries.length,
    totalAlreadyImportedCount,
    providerLabelById,
  });
  const showFilter = filterProviders.length > 1;
  // An empty preview can still have older matches beyond the first scan.
  const showImportAll = allQueriesSettled || visibleEntries.length > 0;
  const showLoadMore = hasMoreSessions(queries, pageLimit);
  const showListHeader = hasListHeader({
    showToolbar: showFilter || showImportAll,
    isClientReady: Boolean(client),
    isSnapshotUnsupported,
    hasNoImportableProviders,
    isLoadingSessions,
    hasRows: visibleEntries.length > 0,
    importErrored: importMutation.isError,
    hasProviderErrors: providerErrorRows.length > 0,
  });
  const listHeader = useMemo(
    () =>
      showListHeader ? (
        <View style={styles.listHeaderContent}>
          {showFilter || showImportAll ? (
            <View style={styles.toolbar}>
              {showFilter ? (
                <View ref={filterAnchorRef} collapsable={false} style={styles.filterTriggerWrap}>
                  <Pressable
                    disabled={isImporting}
                    onPress={handleFilterOpen}
                    style={filterTriggerStyle}
                    testID="import-session-filter-trigger"
                    accessibilityRole="button"
                    accessibilityLabel={`Filter: ${selectedProviderLabel}`}
                  >
                    {selectedProvider === ALL_FILTER_VALUE ? (
                      <Layers size={14} color={theme.colors.foregroundMuted} />
                    ) : (
                      <SelectedProviderIcon size={14} color={theme.colors.foregroundMuted} />
                    )}
                    <Text style={styles.filterTriggerText} numberOfLines={1}>
                      {selectedProviderLabel}
                    </Text>
                    <ChevronDown size={14} color={theme.colors.foregroundMuted} />
                  </Pressable>
                  <Combobox
                    options={filterComboboxOptions}
                    value={selectedProvider}
                    onSelect={handleFilterSelect}
                    renderOption={renderFilterOption}
                    searchable={false}
                    title="Filter by provider"
                    open={isFilterOpen}
                    onOpenChange={setIsFilterOpen}
                    anchorRef={filterAnchorRef}
                    desktopPlacement="bottom-start"
                    desktopPreventInitialFlash
                  />
                </View>
              ) : null}
              {showImportAll ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={importDisabled || (visibleEntries.length === 0 && query.length > 0)}
                  onPress={handleImportAll}
                  testID="import-session-import-all"
                >
                  {t("importSession.batch.importAll")}
                </Button>
              ) : null}
            </View>
          ) : null}
          <SheetStatusMessages
            isClientReady={Boolean(client)}
            isSnapshotUnsupported={isSnapshotUnsupported}
            hasNoImportableProviders={hasNoImportableProviders}
            isLoadingSessions={isLoadingSessions}
            hasRows={visibleEntries.length > 0}
            importErrored={importMutation.isError}
          />
          {providerErrorRows.length > 0 ? (
            <ProviderErrorBanner rows={providerErrorRows} onRetry={handleRetryProvider} />
          ) : null}
        </View>
      ) : null,
    [
      showListHeader,
      showFilter,
      showImportAll,
      query,
      handleImportAll,
      isImporting,
      importDisabled,
      t,
      filterTriggerStyle,
      handleFilterOpen,
      selectedProvider,
      theme.colors.foregroundMuted,
      SelectedProviderIcon,
      selectedProviderLabel,
      filterComboboxOptions,
      handleFilterSelect,
      renderFilterOption,
      isFilterOpen,
      client,
      isSnapshotUnsupported,
      hasNoImportableProviders,
      isLoadingSessions,
      visibleEntries.length,
      importMutation.isError,
      providerErrorRows,
      handleRetryProvider,
    ],
  );
  const listFooter = useMemo(
    () => (
      <>
        {showLoadMore ? (
          <View style={styles.footer}>
            <Button
              variant="ghost"
              onPress={handleLoadMore}
              disabled={isRefreshing || isImporting}
              testID="import-session-load-more"
            >
              {t("importSession.actions.loadMore")}
            </Button>
          </View>
        ) : null}
        {showEmptyState ? <SheetEmptyState title={emptyStateTitle} /> : null}
      </>
    ),
    [showLoadMore, handleLoadMore, isRefreshing, isImporting, t, showEmptyState, emptyStateTitle],
  );
  const footer = useMemo(() => {
    if (batchMutation.isPending) {
      return (
        <>
          <Text style={styles.statusText} accessibilityLiveRegion="polite">
            {t("importSession.batch.progress", { count: completed })}
          </Text>
          <Button variant="ghost" onPress={onClose}>
            {t("common.actions.cancel")}
          </Button>
        </>
      );
    }
    if (batchMutation.error) {
      return <Text style={styles.errorText}>{batchMutation.error.message}</Text>;
    }
    if (result) {
      return (
        <BatchResult
          result={result}
          providerLabels={providerLabelById}
          disabled={importDisabled}
          onRetry={handleRetryBatch}
        />
      );
    }
    if (selectedEntries.length === 0) return null;
    return (
      <>
        <Text style={styles.statusText}>
          {t("importSession.batch.selected", { count: selectedEntries.length })}
        </Text>
        <Button
          variant="default"
          disabled={importDisabled || isRefreshing}
          onPress={handleImportSelected}
          testID="import-session-import-selected"
        >
          {t("importSession.batch.importSelected")}
        </Button>
      </>
    );
  }, [
    batchMutation.isPending,
    batchMutation.error,
    completed,
    result,
    providerLabelById,
    importDisabled,
    handleRetryBatch,
    selectedEntries.length,
    isRefreshing,
    handleImportSelected,
    onClose,
    t,
  ]);
  return (
    <SessionRows
      visible={visible}
      onClose={onClose}
      header={header}
      listHeader={listHeader}
      listFooter={listFooter}
      footer={footer}
      serverId={serverId}
      entries={visibleEntries}
      disabled={importDisabled}
      selectedKeys={selectedKeys}
      onToggle={handleToggle}
      importingSessionKey={importingSessionKey}
      resolveFolder={resolveFolder}
      onImportSession={handleImportSession}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  subtitleText: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  subtitleAction: {
    marginHorizontal: -theme.spacing[2],
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    paddingBottom: theme.spacing[2],
  },
  filterTriggerWrap: {
    flex: 1,
    minWidth: 0,
  },
  filterTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    alignSelf: "flex-start",
    maxWidth: "100%",
    paddingVertical: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  filterTriggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  filterTriggerPressed: {
    backgroundColor: theme.colors.surface3,
  },
  filterTriggerText: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  listBody: {
    gap: 0,
  },
  list: {
    flex: 1,
    minHeight: 0,
    marginHorizontal: -theme.spacing[2],
  },
  listHeader: {
    marginHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[4],
  },
  listHeaderContent: {
    gap: theme.spacing[4],
  },
  smallList: {
    gap: theme.spacing[1],
  },
  listFooter: {
    marginHorizontal: theme.spacing[2],
  },
  listRow: {
    marginHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  footer: {
    paddingTop: theme.spacing[2],
    alignItems: "center",
  },
  selectableRow: {
    flexDirection: "row",
    marginHorizontal: -theme.spacing[2],
  },
  checkbox: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
  },
  row: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  rowHovered: {
    backgroundColor: theme.colors.surfaceHover,
  },
  rowPressed: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  rowIconWrap: {
    width: theme.iconSize.md,
    paddingTop: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  rowContent: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  rowHeader: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  rowTitle: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  rowMeta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  rowPreview: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
  },
  rowFolder: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  statusText: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  errorBanner: {
    marginBottom: theme.spacing[2],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
  },
  errorRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  errorContent: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  errorText: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
  errorDetail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  emptyState: {
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[8],
    paddingHorizontal: theme.spacing[4],
  },
  emptyStateIcon: {
    opacity: 0.6,
    marginBottom: theme.spacing[1],
  },
  emptyStateTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
