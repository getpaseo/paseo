import {
  getDesktopHost,
  type BrowserBookmarkAddResult,
  type BrowserBookmarkEntry,
  type BrowserBookmarkInput,
  type BrowserBookmarkRemoveResult,
  type BrowserHistoryClearResult,
  type BrowserHistoryEntry,
  type BrowserHistoryRecordInput,
  type BrowserHistoryRecordResult,
  type BrowserHistorySearchInput,
  type BrowserHistoryTitleInput,
  type DesktopBrowserBridge,
} from "@/desktop/host";

export type { BrowserBookmarkEntry, BrowserHistoryEntry };

export const BROWSER_HISTORY_SUGGESTION_LIMIT = 8;

export type BrowserHistoryBridgePort = Partial<
  Pick<
    DesktopBrowserBridge,
    | "recordHistory"
    | "updateHistoryTitle"
    | "searchHistory"
    | "listBookmarks"
    | "addBookmark"
    | "removeBookmark"
    | "clearHistory"
  >
>;

export interface BrowserHistoryRecorder {
  record(input: BrowserHistoryRecordInput): Promise<BrowserHistoryRecordResult>;
  updateTitle(input: BrowserHistoryTitleInput): Promise<BrowserHistoryRecordResult>;
}

function bridgeUnavailable(): Error {
  return new Error("Browser history bridge is unavailable");
}

/**
 * Thin IPC client over the desktop-main browser history store. Every call is
 * scoped to one profile slug; the main-process store owns persistence and
 * per-profile isolation.
 */
export function createBrowserHistoryClient(bridge: BrowserHistoryBridgePort) {
  return {
    async recordHistory(input: BrowserHistoryRecordInput): Promise<BrowserHistoryRecordResult> {
      if (!bridge.recordHistory) throw bridgeUnavailable();
      return bridge.recordHistory(input);
    },
    async updateHistoryTitle(input: BrowserHistoryTitleInput): Promise<BrowserHistoryRecordResult> {
      if (!bridge.updateHistoryTitle) throw bridgeUnavailable();
      return bridge.updateHistoryTitle(input);
    },
    async searchHistory(input: BrowserHistorySearchInput): Promise<BrowserHistoryEntry[]> {
      if (!bridge.searchHistory) throw bridgeUnavailable();
      return bridge.searchHistory({
        profileSlug: input.profileSlug,
        query: input.query,
        limit: input.limit ?? BROWSER_HISTORY_SUGGESTION_LIMIT,
      });
    },
    async listBookmarks(input: { profileSlug: string }): Promise<BrowserBookmarkEntry[]> {
      if (!bridge.listBookmarks) throw bridgeUnavailable();
      return bridge.listBookmarks(input);
    },
    async addBookmark(input: BrowserBookmarkInput): Promise<BrowserBookmarkAddResult> {
      if (!bridge.addBookmark) throw bridgeUnavailable();
      return bridge.addBookmark(input);
    },
    async removeBookmark(input: {
      profileSlug: string;
      url: string;
    }): Promise<BrowserBookmarkRemoveResult> {
      if (!bridge.removeBookmark) throw bridgeUnavailable();
      return bridge.removeBookmark(input);
    },
    async clearHistory(input: { profileSlug: string }): Promise<BrowserHistoryClearResult> {
      if (!bridge.clearHistory) throw bridgeUnavailable();
      return bridge.clearHistory(input);
    },
  };
}

export type BrowserHistoryClient = ReturnType<typeof createBrowserHistoryClient>;

export function getDefaultBrowserHistoryClient(): BrowserHistoryClient {
  return createBrowserHistoryClient(getDesktopHost()?.browser ?? {});
}

/** Recorder adapter used by the resident-webview navigation hook. */
export function createDesktopBrowserHistoryRecorder(
  client: BrowserHistoryClient = getDefaultBrowserHistoryClient(),
): BrowserHistoryRecorder {
  return {
    record: (input) => client.recordHistory(input),
    updateTitle: (input) => client.updateHistoryTitle(input),
  };
}

export function isRecordableBrowserHistoryUrl(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Highlight movement for URL-bar suggestions. Starts at -1 (no highlight);
 * ArrowDown from -1 selects the first entry; movement clamps at both ends so
 * pressing ArrowUp at the first entry (or ArrowDown at the last) is stable.
 */
export function nextHighlightedSuggestionIndex(
  current: number,
  direction: "up" | "down",
  count: number,
): number {
  if (count <= 0) return -1;
  if (direction === "down") return Math.min(count - 1, current + 1);
  return Math.max(-1, current - 1);
}
