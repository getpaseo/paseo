import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import {
  BrowserDownloadManager,
  createFileBrowserDownloadSettingsStore,
  installBrowserDownloads,
  readBrowserDownloadActionInput,
  readBrowserDownloadSettingsInput,
  uniquifyDownloadPath,
  type BrowserDownloadEventPayload,
  type BrowserDownloadSettings,
} from "./browser-downloads.js";
import { PASEO_BROWSER_PROFILE_PARTITION } from "./browser-partition.js";

type ItemListener = (event: unknown, state?: string) => void;

class FakeDownloadItem {
  savePath = "";
  paused = false;
  cancelled = false;
  resumed = 0;
  state: "progressing" | "completed" | "cancelled" | "interrupted" = "progressing";
  percent = 0;
  received = 0;
  total = 100;
  resumable = false;
  private listeners = new Map<string, ItemListener[]>();

  constructor(private filename: string) {}

  getFilename(): string {
    return this.filename;
  }
  getSavePath(): string {
    return this.savePath;
  }
  setSavePath(candidate: string): void {
    this.savePath = candidate;
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.resumed += 1;
    this.paused = false;
  }
  cancel(): void {
    this.cancelled = true;
    this.state = "cancelled";
  }
  canResume(): boolean {
    return this.resumable;
  }
  isPaused(): boolean {
    return this.paused;
  }
  getState(): string {
    return this.state;
  }
  getPercentComplete(): number {
    return this.percent;
  }
  getReceivedBytes(): number {
    return this.received;
  }
  getTotalBytes(): number {
    return this.total;
  }
  getURL(): string {
    return "https://example.com/file";
  }
  on(event: string, listener: ItemListener): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }
  emitUpdated(state: "progressing" | "interrupted"): void {
    this.state = state;
    for (const listener of this.listeners.get("updated") ?? []) listener({}, state);
  }
  emitDone(state: "completed" | "cancelled" | "interrupted"): void {
    this.state = state;
    for (const listener of this.listeners.get("done") ?? []) listener({}, state);
  }
}

class FakeSession {
  private willDownloadListeners: Array<
    (event: unknown, item: FakeDownloadItem, webContents: unknown) => void
  > = [];
  on(event: string, listener: never): void {
    if (event === "will-download") {
      this.willDownloadListeners.push(listener);
    }
  }
  emitWillDownload(item: FakeDownloadItem, webContents: unknown = { id: 7 }): void {
    for (const listener of this.willDownloadListeners) listener({}, item, webContents);
  }
  get listenerCount(): number {
    return this.willDownloadListeners.length;
  }
}

function createManager(
  overrides: {
    settings?: BrowserDownloadSettings;
    usable?: (dir: string) => boolean;
    exists?: (candidate: string) => boolean;
    saveDialog?: (defaultPath: string) => string;
  } = {},
) {
  const events: BrowserDownloadEventPayload[] = [];
  const emitHostIds: Array<number | null> = [];
  const savedSettings: BrowserDownloadSettings[] = [];
  let counter = 0;
  const manager = new BrowserDownloadManager({
    getDefaultDownloadsDir: () => "/home/user/Downloads",
    settings: overrides.settings ?? { folderPath: null, askWhere: false },
    settingsStore: {
      load: async () => overrides.settings ?? { folderPath: null, askWhere: false },
      save: async (next) => {
        savedSettings.push(next);
        return true;
      },
    },
    isUsableDirectory: overrides.usable ?? (() => true),
    pathExists: overrides.exists ?? (() => false),
    // Mirrors dialog.showSaveDialogSync: sync call inside will-download
    // (setSavePath is only valid inside that callback, electron.d.ts:8771).
    showSaveDialogSync: overrides.saveDialog ?? ((defaultPath: string) => defaultPath),
    resolveBrowserId: () => "browser-1",
    resolveHostWebContentsId: () => 99,
    emit: (payload, hostWebContentsId) => {
      events.push(payload);
      emitHostIds.push(hostWebContentsId ?? null);
    },
    createId: () => `download-${++counter}`,
    shell: {
      openPath: async () => "",
      showItemInFolder: () => undefined,
    },
  });
  return { manager, events, savedSettings, emitHostIds };
}

describe("browser downloads manager", () => {
  it("saves to the OS Downloads folder by default and emits partitioned state", () => {
    const { manager, events } = createManager();
    const item = new FakeDownloadItem("report.pdf");

    manager.handleWillDownload(item as never, { id: 7 } as never, PASEO_BROWSER_PROFILE_PARTITION);

    expect(item.savePath).toBe("/home/user/Downloads/report.pdf");
    expect(events[0]).toMatchObject({
      id: "download-1",
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      profileSlug: "default",
      browserId: "browser-1",
      filename: "report.pdf",
      status: "downloading",
      progressPercent: 0,
    });
  });

  it("uniquifies filename collisions instead of silently overwriting", () => {
    const existing = new Set([
      "/home/user/Downloads/report.pdf",
      "/home/user/Downloads/report (1).pdf",
    ]);
    const { manager } = createManager({ exists: (candidate) => existing.has(candidate) });
    const item = new FakeDownloadItem("report.pdf");

    manager.handleWillDownload(item as never, { id: 7 } as never, PASEO_BROWSER_PROFILE_PARTITION);

    expect(item.savePath).toBe("/home/user/Downloads/report (2).pdf");
    expect(uniquifyDownloadPath("/d", "README", (candidate) => candidate === "/d/README")).toBe(
      "/d/README (1)",
    );
    expect(uniquifyDownloadPath("/d", ".env", (candidate) => candidate === "/d/.env")).toBe(
      "/d/.env (1)",
    );
  });

  it("never assigns the same target to two concurrent downloads", () => {
    const { manager } = createManager();
    const first = new FakeDownloadItem("data.zip");
    const second = new FakeDownloadItem("data.zip");

    manager.handleWillDownload(first as never, { id: 7 } as never, PASEO_BROWSER_PROFILE_PARTITION);
    manager.handleWillDownload(second as never, { id: 8 } as never, "persist:paseo-profile-work");

    expect(first.savePath).toBe("/home/user/Downloads/data.zip");
    expect(second.savePath).toBe("/home/user/Downloads/data (1).zip");
  });

  it("falls back to Downloads with a visible notice when the configured folder is unusable", () => {
    const { manager, events } = createManager({
      settings: { folderPath: "/no/such/folder", askWhere: false },
      usable: () => false,
    });
    const item = new FakeDownloadItem("photo.png");

    manager.handleWillDownload(item as never, { id: 7 } as never, PASEO_BROWSER_PROFILE_PARTITION);

    expect(item.savePath).toBe("/home/user/Downloads/photo.png");
    expect(events[0]).toMatchObject({ status: "downloading", notice: "folder-fallback" });
  });

  it("uses the Settings-chosen folder when it is usable", () => {
    const { manager } = createManager({
      settings: { folderPath: "/custom/downloads", askWhere: false },
    });
    const item = new FakeDownloadItem("photo.png");

    manager.handleWillDownload(item as never, { id: 7 } as never, PASEO_BROWSER_PROFILE_PARTITION);

    expect(item.savePath).toBe("/custom/downloads/photo.png");
  });

  it("ask-where resolves synchronously inside will-download (setSavePath is callback-only), cancels visibly on dialog cancel", () => {
    const chosen = createManager({
      settings: { folderPath: null, askWhere: true },
      saveDialog: () => "/chosen/renamed.pdf",
    });
    const item = new FakeDownloadItem("report.pdf");
    chosen.manager.handleWillDownload(
      item as never,
      { id: 7 } as never,
      PASEO_BROWSER_PROFILE_PARTITION,
    );
    // Synchronous: by the time handleWillDownload returns (still inside the
    // Electron will-download callback) the save path must already be set.
    expect(item.savePath).toBe("/chosen/renamed.pdf");
    expect(item.cancelled).toBe(false);
    expect(chosen.events[0]).toMatchObject({ status: "waiting-for-location" });
    expect(chosen.events.at(-1)).toMatchObject({
      status: "downloading",
      savePath: "/chosen/renamed.pdf",
    });

    const cancelled = createManager({
      settings: { folderPath: null, askWhere: true },
      // dialog.showSaveDialogSync returns "" on cancel (electron.d.ts).
      saveDialog: () => "",
    });
    const cancelledItem = new FakeDownloadItem("report.pdf");
    cancelled.manager.handleWillDownload(
      cancelledItem as never,
      { id: 7 } as never,
      PASEO_BROWSER_PROFILE_PARTITION,
    );
    expect(cancelledItem.cancelled).toBe(true);
    expect(cancelledItem.savePath).toBe("");
    expect(cancelled.events.at(-1)).toMatchObject({ status: "cancelled" });
  });

  it("ask-where dialog failure falls back to Downloads with a visible notice, never cancels", () => {
    const failing = createManager({
      settings: { folderPath: "/custom/downloads", askWhere: true },
      saveDialog: () => {
        throw new Error("dialog unavailable");
      },
    });
    const item = new FakeDownloadItem("report.pdf");
    failing.manager.handleWillDownload(
      item as never,
      { id: 7 } as never,
      PASEO_BROWSER_PROFILE_PARTITION,
    );

    expect(item.cancelled).toBe(false);
    expect(item.savePath).toBe("/home/user/Downloads/report.pdf");
    expect(failing.events.at(-1)).toMatchObject({
      status: "downloading",
      notice: "folder-fallback",
    });
  });

  it("emits with the captured host webContents id so main never broadcasts path/name", () => {
    const { manager, emitHostIds } = createManager();
    const item = new FakeDownloadItem("report.pdf");
    manager.handleWillDownload(item as never, { id: 7 } as never, PASEO_BROWSER_PROFILE_PARTITION);

    expect(emitHostIds).toEqual([99]);
  });

  it("file settings store roundtrips folder + askWhere through a real tmp dir (version field tolerated)", async () => {
    const dir = await mkdtemp(nodePath.join(tmpdir(), "paseo-downloads-settings-"));
    try {
      const store = createFileBrowserDownloadSettingsStore(dir);
      await expect(store.save({ folderPath: "/custom/downloads", askWhere: true })).resolves.toBe(
        true,
      );
      const reloaded = createFileBrowserDownloadSettingsStore(dir);
      await expect(reloaded.load()).resolves.toEqual({
        folderPath: "/custom/downloads",
        askWhere: true,
      });

      await expect(reloaded.save({ folderPath: null, askWhere: false })).resolves.toBe(true);
      await expect(createFileBrowserDownloadSettingsStore(dir).load()).resolves.toEqual({
        folderPath: null,
        askWhere: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("maps progress and terminal states, and scopes events per partition", () => {
    const { manager, events } = createManager();
    const item = new FakeDownloadItem("movie.mp4");
    manager.handleWillDownload(item as never, { id: 7 } as never, "persist:paseo-profile-work");
    item.percent = 42;
    item.received = 42;
    item.emitUpdated("progressing");
    expect(events.at(-1)).toMatchObject({
      partition: "persist:paseo-profile-work",
      profileSlug: "work",
      status: "downloading",
      progressPercent: 42,
      receivedBytes: 42,
      totalBytes: 100,
    });

    item.emitDone("interrupted");
    expect(events.at(-1)).toMatchObject({
      status: "failed",
      error: "interrupted",
      canResume: false,
    });

    const other = new FakeDownloadItem("notes.txt");
    manager.handleWillDownload(other as never, { id: 9 } as never, PASEO_BROWSER_PROFILE_PARTITION);
    other.emitDone("completed");
    expect(events.at(-1)).toMatchObject({
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      status: "completed",
      savePath: "/home/user/Downloads/notes.txt",
    });
  });

  it("rejects unknown partitions at install time and installs once per session", () => {
    const { manager } = createManager();
    const session = new FakeSession();
    installBrowserDownloads(session as never, PASEO_BROWSER_PROFILE_PARTITION, manager);
    installBrowserDownloads(session as never, PASEO_BROWSER_PROFILE_PARTITION, manager);
    expect(session.listenerCount).toBe(1);
    expect(() =>
      installBrowserDownloads(session as never, "persist:someone-else", manager),
    ).toThrow();
    expect(session.listenerCount).toBe(1);
  });

  it("validates settings and action inputs strictly (unknown keys rejected)", () => {
    expect(readBrowserDownloadSettingsInput({ folderPath: null, askWhere: true })).toEqual({
      folderPath: null,
      askWhere: true,
    });
    expect(
      readBrowserDownloadSettingsInput({ folderPath: "relative/path", askWhere: false }),
    ).toBeNull();
    expect(
      readBrowserDownloadSettingsInput({ folderPath: null, askWhere: false, evil: 1 }),
    ).toBeNull();
    expect(readBrowserDownloadSettingsInput({ folderPath: 42, askWhere: false })).toBeNull();
    expect(readBrowserDownloadSettingsInput(null)).toBeNull();

    expect(readBrowserDownloadActionInput({ id: "download-1", action: "open" })).toEqual({
      id: "download-1",
      action: "open",
    });
    expect(readBrowserDownloadActionInput({ id: "download-1", action: "delete" })).toBeNull();
    expect(
      readBrowserDownloadActionInput({ id: "download-1", action: "open", path: "/etc/passwd" }),
    ).toBeNull();
    expect(readBrowserDownloadActionInput({ id: "", action: "open" })).toBeNull();
  });

  it("resolves open/show from the manager registry, never from a renderer-supplied path", async () => {
    const opened: string[] = [];
    const shown: string[] = [];
    const events: BrowserDownloadEventPayload[] = [];
    let counter = 0;
    const manager = new BrowserDownloadManager({
      getDefaultDownloadsDir: () => "/home/user/Downloads",
      settings: { folderPath: null, askWhere: false },
      emit: (payload) => events.push(payload),
      createId: () => `download-${++counter}`,
      resolveBrowserId: () => "browser-1",
      shell: {
        openPath: async (candidate) => {
          opened.push(candidate);
          return "";
        },
        showItemInFolder: (candidate) => {
          shown.push(candidate);
        },
      },
    });
    const item = new FakeDownloadItem("report.pdf");
    manager.handleWillDownload(item as never, { id: 7 } as never, PASEO_BROWSER_PROFILE_PARTITION);
    item.emitDone("completed");

    await expect(manager.act({ id: "download-1", action: "open" })).resolves.toMatchObject({
      ok: true,
    });
    await manager.act({ id: "download-1", action: "show" });
    expect(opened).toEqual(["/home/user/Downloads/report.pdf"]);
    expect(shown).toEqual(["/home/user/Downloads/report.pdf"]);

    await expect(manager.act({ id: "missing", action: "open" })).resolves.toMatchObject({
      ok: false,
    });
    // Cancel on a completed download is a no-op; cancel on a running one works.
    await expect(manager.act({ id: "download-1", action: "cancel" })).resolves.toMatchObject({
      ok: false,
      code: "already_terminal",
    });
    const running = new FakeDownloadItem("big.zip");
    manager.handleWillDownload(
      running as never,
      { id: 7 } as never,
      PASEO_BROWSER_PROFILE_PARTITION,
    );
    await expect(manager.act({ id: "download-2", action: "cancel" })).resolves.toMatchObject({
      ok: true,
    });
    expect(running.cancelled).toBe(true);
  });

  it("persists settings through the injected store and survives a reload", async () => {
    const stored: { value: BrowserDownloadSettings | null } = { value: null };
    const store = {
      load: async (): Promise<BrowserDownloadSettings> =>
        stored.value ?? { folderPath: null, askWhere: false },
      save: async (next: BrowserDownloadSettings): Promise<boolean> => {
        stored.value = next;
        return true;
      },
    };
    const first = new BrowserDownloadManager({
      getDefaultDownloadsDir: () => "/home/user/Downloads",
      settingsStore: store,
      emit: () => undefined,
    });
    await first.loadSettings();
    await first.setSettings({ folderPath: "/custom", askWhere: true });
    expect(stored.value).toEqual({ folderPath: "/custom", askWhere: true });

    const second = new BrowserDownloadManager({
      getDefaultDownloadsDir: () => "/home/user/Downloads",
      settingsStore: store,
      emit: () => undefined,
    });
    await second.loadSettings();
    expect(second.getSettings()).toEqual({ folderPath: "/custom", askWhere: true });
  });
});
