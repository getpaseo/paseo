import { useCallback, useRef, type ReactElement } from "react";
import { FlatList, Text, View, type ListRenderItemInfo } from "react-native";
import { useTranslation } from "react-i18next";
import { isIOS } from "@/constants/platform";
import { WorkspaceTreeSeparator, workspaceTreeRowStyles } from "@/components/tree-primitives";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useOverlayFlatListScrollbar } from "@/components/ui/overlay-scrollbar/use-overlay-flat-list-scrollbar";
import { useHostQuery } from "@/data/host-query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useHostRuntimeClient, useHostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import { resolveFileFilterView, type FileFilterMatch, type FileFilterResponse } from "./model";

const SEARCH_DEBOUNCE_MS = 100;
const SEARCH_LIMIT = 100;
export const FILE_FILTER_QUERY_KEY = "fileExplorerFilter";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function matchKey(match: FileFilterMatch): string {
  return `${match.kind}:${match.path}`;
}

/** The Files list while a filter is typed: matches from anywhere in the workspace. */
export function FileFilterResults({
  serverId,
  workspaceRoot,
  query,
  showHiddenFiles,
  isCompact,
  renderMatch,
}: {
  serverId: string;
  workspaceRoot: string;
  query: string;
  showHiddenFiles: boolean;
  isCompact: boolean;
  renderMatch: (match: FileFilterMatch, index: number) => ReactElement;
}): ReactElement {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connectionStatus = useHostRuntimeConnectionStatus(serverId);
  const canFetch = Boolean(client && connectionStatus === "online");
  const isHostUnavailable = connectionStatus === "offline" || connectionStatus === "error";
  const debouncedQuery = useDebouncedValue(query, SEARCH_DEBOUNCE_MS);
  const search = useHostQuery({
    serverId,
    queryKey: [FILE_FILTER_QUERY_KEY, serverId, workspaceRoot, debouncedQuery],
    read: async (hostClient): Promise<FileFilterResponse> => {
      const payload = await hostClient.getDirectorySuggestions({
        cwd: workspaceRoot,
        query: debouncedQuery,
        includeFiles: true,
        includeDirectories: true,
        limit: SEARCH_LIMIT,
      });
      if (payload.error) throw new Error(payload.error);
      return { query: debouncedQuery, entries: payload.entries };
    },
    dataShape: "list",
    staleTimeMs: 0,
    retry: false,
  });
  const queryError = search.error && debouncedQuery === query ? toErrorMessage(search.error) : null;
  const view = resolveFileFilterView({
    query,
    response: search.data,
    error:
      queryError ??
      (!canFetch && isHostUnavailable ? t("workspace.terminal.hostDisconnected") : null),
    isFetching: search.isFetching,
    isOffline: !canFetch,
    showHiddenFiles,
  });

  const listRef = useRef<FlatList<FileFilterMatch>>(null);
  const scrollbar = useOverlayFlatListScrollbar(listRef, { enabled: !isCompact });
  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<FileFilterMatch>) => renderMatch(item, index),
    [renderMatch],
  );
  const { refetch } = search;
  const handleRetry = useCallback(() => {
    if (canFetch) void refetch();
  }, [canFetch, refetch]);

  if (view.status === "results") {
    return (
      <View style={styles.fill}>
        <FlatList
          ref={listRef}
          style={[styles.fill, isIOS && workspaceTreeRowStyles.insets]}
          contentContainerStyle={isIOS ? workspaceTreeRowStyles.group : styles.content}
          ItemSeparatorComponent={isIOS ? WorkspaceTreeSeparator : undefined}
          data={view.matches}
          renderItem={renderItem}
          keyExtractor={matchKey}
          keyboardShouldPersistTaps="handled"
          testID="file-filter-results"
          onLayout={scrollbar.onLayout}
          onScroll={scrollbar.onScroll}
          onContentSizeChange={scrollbar.onContentSizeChange}
          scrollEventThrottle={16}
          showsVerticalScrollIndicator={!scrollbar.enabled}
        />
        {scrollbar.overlay}
      </View>
    );
  }

  return (
    <View style={styles.state}>
      {view.status === "loading" ? (
        <>
          <ThemedLoadingSpinner size="small" uniProps={mutedColorMapping} />
          <Text style={styles.stateText}>{t("workspace.fileExplorer.filter.loading")}</Text>
        </>
      ) : null}
      {view.status === "empty" ? (
        <Text style={styles.stateText}>{t("workspace.fileExplorer.filter.empty")}</Text>
      ) : null}
      {view.status === "error" ? (
        <>
          <Text style={styles.errorText}>{view.message}</Text>
          <Button variant="outline" size="sm" disabled={!canFetch} onPress={handleRetry}>
            {t("workspace.fileExplorer.actions.retry")}
          </Button>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  fill: {
    flex: 1,
    minHeight: 0,
  },
  content: {
    paddingTop: theme.spacing[2],
  },
  state: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
  },
  stateText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  errorText: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
}));
