import { beforeEach, describe, expect, it } from "vitest";
import {
  activeDownloadCount,
  downloadsForPartition,
  isBrowserDownloadEvent,
  useBrowserDownloadsStore,
} from "./downloads-store";
import type { DesktopBrowserDownloadEvent } from "@/desktop/host";

function makeEvent(
  overrides: Partial<DesktopBrowserDownloadEvent> = {},
): DesktopBrowserDownloadEvent {
  return {
    id: "download-1",
    partition: "persist:paseo-profile-work",
    profileSlug: "work",
    browserId: "browser-1",
    filename: "report.pdf",
    status: "downloading",
    progressPercent: 10,
    receivedBytes: 10,
    totalBytes: 100,
    savePath: null,
    error: null,
    notice: null,
    canResume: false,
    ...overrides,
  };
}

describe("browser downloads store", () => {
  beforeEach(() => {
    useBrowserDownloadsStore.setState({ downloadsById: {} });
  });

  it("keys state by download id and scopes reads per partition", () => {
    const store = useBrowserDownloadsStore.getState();
    store.applyEvent(makeEvent());
    store.applyEvent(makeEvent({ id: "download-2", partition: "persist:paseo-browser" }));
    store.applyEvent(makeEvent({ progressPercent: 55 }));

    const state = useBrowserDownloadsStore.getState();
    expect(state.downloadsById["download-1"]?.progressPercent).toBe(55);
    expect(downloadsForPartition(state.downloadsById, "persist:paseo-profile-work")).toHaveLength(
      1,
    );
    expect(downloadsForPartition(state.downloadsById, null)).toEqual([]);
    expect(activeDownloadCount(state.downloadsById, "persist:paseo-profile-work")).toBe(1);
  });

  it("survives until dismissed after a terminal state", () => {
    const store = useBrowserDownloadsStore.getState();
    store.applyEvent(makeEvent({ status: "completed", savePath: "/tmp/report.pdf" }));
    expect(useBrowserDownloadsStore.getState().downloadsById["download-1"]).toBeDefined();
    expect(
      activeDownloadCount(
        useBrowserDownloadsStore.getState().downloadsById,
        "persist:paseo-profile-work",
      ),
    ).toBe(0);
    store.dismiss("download-1");
    expect(useBrowserDownloadsStore.getState().downloadsById).toEqual({});
  });

  it("rejects malformed payloads instead of storing them", () => {
    expect(isBrowserDownloadEvent(makeEvent())).toBe(true);
    expect(isBrowserDownloadEvent({ ...makeEvent(), status: "bogus" })).toBe(false);
    expect(isBrowserDownloadEvent({ ...makeEvent(), id: "" })).toBe(false);
    expect(isBrowserDownloadEvent(null)).toBe(false);
    useBrowserDownloadsStore.getState().applyEvent({ garbage: true } as never);
    expect(useBrowserDownloadsStore.getState().downloadsById).toEqual({});
  });

  it("clamps progress into 0..100", () => {
    useBrowserDownloadsStore.getState().applyEvent(makeEvent({ progressPercent: 140 }));
    expect(useBrowserDownloadsStore.getState().downloadsById["download-1"]?.progressPercent).toBe(
      100,
    );
  });
});
