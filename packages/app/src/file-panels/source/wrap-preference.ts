import { useCallback } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { useFetchQuery } from "@/data/query";
import { readValidatedJson } from "@/storage/validated-storage";

export const SOURCE_WRAP_LINES_STORAGE_KEY = "@paseo:source-wrap-lines";
export const SOURCE_WRAP_LINES_QUERY_KEY = ["source-wrap-lines"];

/** Markdown is prose, so its paragraphs wrap by default; code keeps its lines. */
const WRAPPED_EXTENSIONS = new Set(["md", "markdown"]);

const sourceWrapLinesSchema = z.boolean();

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

const productionStorage: KeyValueStorage = AsyncStorage;

export function defaultWrapLinesForFile(filename: string): boolean {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  return WRAPPED_EXTENSIONS.has(extension);
}

export async function loadSourceWrapLinesFromStorage(
  storage: KeyValueStorage = productionStorage,
): Promise<boolean | null> {
  return readValidatedJson(storage, SOURCE_WRAP_LINES_STORAGE_KEY, sourceWrapLinesSchema);
}

export async function saveSourceWrapLines(input: {
  queryClient: QueryClient;
  wrapLines: boolean;
  storage?: KeyValueStorage;
}): Promise<void> {
  const storage = input.storage ?? productionStorage;
  input.queryClient.setQueryData<boolean | null>(SOURCE_WRAP_LINES_QUERY_KEY, input.wrapLines);
  await storage.setItem(SOURCE_WRAP_LINES_STORAGE_KEY, JSON.stringify(input.wrapLines));
}

export function useSourceWrapLines(filename: string): {
  wrapLines: boolean;
  toggleWrapLines: () => void;
} {
  const queryClient = useQueryClient();
  const { data } = useFetchQuery({
    queryKey: SOURCE_WRAP_LINES_QUERY_KEY,
    queryFn: () => loadSourceWrapLinesFromStorage(productionStorage),
    dataShape: "value",
    immutableWhen: () => true,
    gcTime: Number.POSITIVE_INFINITY,
  });

  const wrapLines = data ?? defaultWrapLinesForFile(filename);
  const toggleWrapLines = useCallback(() => {
    void saveSourceWrapLines({
      queryClient,
      wrapLines: !wrapLines,
      storage: productionStorage,
    });
  }, [queryClient, wrapLines]);

  return { wrapLines, toggleWrapLines };
}
