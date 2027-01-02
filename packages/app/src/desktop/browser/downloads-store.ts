import { create } from "zustand";
import type { DesktopBrowserDownloadEvent, DesktopBrowserDownloadStatus } from "@/desktop/host";

/**
 * Renderer-side download state, keyed by download id. In-memory only:
 * entries live in the main-process manager until terminal, and this store
 * keeps them visible across pane closes until dismissed after a terminal
 * state. Nothing here is persisted, and payloads never carry credentials.
 */

const DOWNLOAD_STATUSES = new Set<string>([
  "waiting-for-location",
  "downloading",
  "paused",
  "completed",
  "cancelled",
  "failed",
]);

export function isBrowserDownloadEvent(payload: unknown): payload is DesktopBrowserDownloadEvent {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.partition === "string" &&
    record.partition.length > 0 &&
    typeof record.filename === "string" &&
    record.filename.length > 0 &&
    typeof record.status === "string" &&
    DOWNLOAD_STATUSES.has(record.status) &&
    typeof record.progressPercent === "number" &&
    Number.isFinite(record.progressPercent) &&
    typeof record.receivedBytes === "number" &&
    typeof record.totalBytes === "number"
  );
}

export function isTerminalDownloadStatus(status: DesktopBrowserDownloadStatus): boolean {
  return status === "completed" || status === "cancelled" || status === "failed";
}

export function downloadsForPartition(
  byId: Record<string, DesktopBrowserDownloadEvent>,
  partition: string | null,
): DesktopBrowserDownloadEvent[] {
  if (!partition) {
    return [];
  }
  return Object.values(byId)
    .filter((download) => download.partition === partition)
    .sort((a, b) => b.id.localeCompare(a.id));
}

export function activeDownloadCount(
  byId: Record<string, DesktopBrowserDownloadEvent>,
  partition: string | null,
): number {
  return downloadsForPartition(byId, partition).filter(
    (download) => !isTerminalDownloadStatus(download.status),
  ).length;
}

interface BrowserDownloadsState {
  downloadsById: Record<string, DesktopBrowserDownloadEvent>;
  applyEvent: (payload: DesktopBrowserDownloadEvent) => void;
  dismiss: (id: string) => void;
}

export const useBrowserDownloadsStore = create<BrowserDownloadsState>()((set) => ({
  downloadsById: {},
  applyEvent: (payload) => {
    if (!isBrowserDownloadEvent(payload)) {
      return;
    }
    const normalized: DesktopBrowserDownloadEvent = {
      ...payload,
      progressPercent: Math.min(100, Math.max(0, Math.round(payload.progressPercent))),
    };
    set((state) => ({
      downloadsById: { ...state.downloadsById, [normalized.id]: normalized },
    }));
  },
  dismiss: (id) => {
    set((state) => {
      if (!state.downloadsById[id]) {
        return state;
      }
      const next = { ...state.downloadsById };
      delete next[id];
      return { downloadsById: next };
    });
  },
}));
