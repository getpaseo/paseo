import { addProjectCopy } from "@/i18n/add-project-copy";
import { useMemo } from "react";
import { useHostQuery } from "@/data/host-query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { GithubRepositoryChoice } from "./model";
import { resolveSearch, type SearchResult } from "./search-result";

export type { SearchResult } from "./search-result";

const SEARCH_DEBOUNCE_MS = 250;
const EMPTY_PATHS: string[] = [];
const EMPTY_REPOSITORIES: GithubRepositoryChoice[] = [];

/** Directories on the host matching `query`, debounced while the user types. */
export function useDirectorySearch(input: {
  hostId: string | null;
  query: string;
  enabled: boolean;
}): SearchResult<string> {
  const { hostId } = input;
  const client = useHostRuntimeClient(hostId ?? "");
  const isConnected = useHostRuntimeIsConnected(hostId ?? "");
  const debouncedQuery = useDebouncedValue(input.query, SEARCH_DEBOUNCE_MS);
  const online = Boolean(client && isConnected);
  const search = useHostQuery({
    serverId: hostId,
    queryKey: ["add-project-flow-directories", hostId, debouncedQuery],
    read: async (hostClient) => {
      const payload = await hostClient.getDirectorySuggestions({
        query: debouncedQuery,
        includeDirectories: true,
        includeFiles: false,
        limit: 30,
      });
      const items =
        payload.entries?.flatMap((entry) => (entry.kind === "directory" ? [entry.path] : [])) ?? [];
      return { hostId, query: debouncedQuery, items, error: payload.error ?? null };
    },
    enabled: input.enabled,
    dataShape: "list",
    retry: false,
    staleTimeMs: 15_000,
  });
  const failed = search.isError ? addProjectCopy("directorySearchError") : null;
  return useMemo(
    () =>
      resolveSearch({
        enabled: input.enabled,
        online,
        hostId,
        query: input.query,
        debouncedQuery,
        data: search.data,
        failed,
        empty: EMPTY_PATHS,
      }),
    [debouncedQuery, failed, hostId, input.enabled, input.query, online, search.data],
  );
}

/** GitHub repositories the host's account can see, matching `query`. */
export function useGithubRepositorySearch(input: {
  hostId: string | null;
  query: string;
  enabled: boolean;
}): SearchResult<GithubRepositoryChoice> {
  const { hostId } = input;
  const client = useHostRuntimeClient(hostId ?? "");
  const isConnected = useHostRuntimeIsConnected(hostId ?? "");
  const debouncedQuery = useDebouncedValue(input.query, SEARCH_DEBOUNCE_MS);
  const online = Boolean(client && isConnected);
  const search = useHostQuery({
    serverId: hostId,
    queryKey: ["add-project-flow-github", hostId, debouncedQuery],
    read: async (hostClient) => {
      const payload = await hostClient.searchGithubRepositories({
        query: debouncedQuery,
        limit: 30,
      });
      let error: string | null = payload.error ?? null;
      if (!error && payload.available === false) error = addProjectCopy("githubUnavailable");
      return {
        hostId,
        query: debouncedQuery,
        items: error ? EMPTY_REPOSITORIES : payload.repositories,
        error,
      };
    },
    enabled: input.enabled,
    dataShape: "list",
    retry: false,
    staleTimeMs: 15_000,
  });
  const failed = search.isError ? addProjectCopy("githubSearchError") : null;
  return useMemo(
    () =>
      resolveSearch({
        enabled: input.enabled,
        online,
        hostId,
        query: input.query,
        debouncedQuery,
        data: search.data,
        failed,
        empty: EMPTY_REPOSITORIES,
      }),
    [debouncedQuery, failed, hostId, input.enabled, input.query, online, search.data],
  );
}
