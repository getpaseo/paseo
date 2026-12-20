import type {
  DaemonClient,
  FetchRecentProviderSessionEntry,
} from "@getpaseo/client/internal/daemon-client";
import {
  getSessionRowKey,
  MAX_PER_PROVIDER_LIMIT,
} from "@/components/import-session-sheet-view-model";
import { toErrorMessage } from "@/utils/error-messages";

export interface ImportBatchTarget {
  entries: readonly FetchRecentProviderSessionEntry[];
  providers: readonly string[];
  previousImports?: ReadonlySet<string>;
}

interface ImportBatchInput extends ImportBatchTarget {
  client: Pick<DaemonClient, "fetchRecentProviderSessions">;
  cwd: string | null;
  query: string;
  signal?: AbortSignal;
  importOne: (entry: FetchRecentProviderSessionEntry) => Promise<unknown>;
  onProgress: (completed: number) => void;
}

export interface ImportBatchResult {
  imported: number;
  importedKeys: ReadonlySet<string>;
  failedEntries: Array<{ entry: FetchRecentProviderSessionEntry; message: string }>;
  failedProviders: Array<{ provider: string; message: string | null }>;
}

export async function runImportBatch(input: ImportBatchInput): Promise<ImportBatchResult> {
  const importedKeys = new Set(input.previousImports);
  const result: ImportBatchResult = {
    imported: 0,
    importedKeys,
    failedEntries: [],
    failedProviders: [],
  };
  const attempted = new Set<string>();

  async function importEntries(entries: readonly FetchRecentProviderSessionEntry[]) {
    for (const entry of entries) {
      if (input.signal?.aborted) return;
      const key = getSessionRowKey(entry);
      if (importedKeys.has(key) || attempted.has(key)) continue;
      attempted.add(key);
      try {
        await input.importOne(entry);
        importedKeys.add(key);
        result.imported++;
      } catch (error) {
        result.failedEntries.push({ entry, message: toErrorMessage(error) });
      }
      if (!input.signal?.aborted) input.onProgress(attempted.size);
    }
  }

  await importEntries(input.entries);
  for (const provider of input.providers) {
    // The daemon drops active imports before slicing, so the next page starts at zero.
    while (!input.signal?.aborted) {
      let page;
      try {
        page = await input.client.fetchRecentProviderSessions({
          providers: [provider],
          limit: MAX_PER_PROVIDER_LIMIT,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.query ? { query: input.query } : {}),
        });
      } catch (error) {
        result.failedProviders.push({ provider, message: toErrorMessage(error) });
        break;
      }
      const failure = page.providerErrors?.find((error) => error.provider === provider);
      if (failure) {
        result.failedProviders.push(failure);
        break;
      }
      const before = result.imported;
      await importEntries(page.entries);
      // Search scans a fixed window. Without a query, each import expands the
      // scan past hidden metadata rows, even when they made this page short.
      const full = page.entries.length === MAX_PER_PROVIDER_LIMIT;
      if (result.imported === before) {
        // Failed rows can legitimately remain. Successful rows should disappear.
        if (full || page.entries.some((entry) => importedKeys.has(getSessionRowKey(entry)))) {
          result.failedProviders.push({ provider, message: null });
        }
        break;
      }
      if (input.query && !full) break;
    }
  }
  return result;
}
