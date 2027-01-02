import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { BrowserWindow, DownloadItem, Session, WebContents } from "electron";
import { parseBrowserPartition } from "./browser-partition.js";

/**
 * Per-partition download manager (DL-01/DL-02).
 *
 * Installs `will-download` on each Paseo browser partition session only —
 * never on the default session. Downloads default to the OS Downloads
 * folder or the Settings-chosen folder, collide by uniquifying (never a
 * silent overwrite), and every state change is emitted keyed by
 * download id + partition so the pane UI can show progress/completion/
 * failure per profile. No credential-adjacent data ever enters this state:
 * payloads carry filename, byte counts, percent and the saved path only.
 */

export type BrowserDownloadStatus =
  | "waiting-for-location"
  | "downloading"
  | "paused"
  | "completed"
  | "cancelled"
  | "failed";

export interface BrowserDownloadEventPayload {
  id: string;
  partition: string;
  profileSlug: string | null;
  browserId: string | null;
  filename: string;
  status: BrowserDownloadStatus;
  progressPercent: number;
  receivedBytes: number;
  totalBytes: number;
  savePath: string | null;
  error: string | null;
  notice: "folder-fallback" | null;
  canResume: boolean;
}

export interface BrowserDownloadSettings {
  folderPath: string | null;
  askWhere: boolean;
}

export const DEFAULT_BROWSER_DOWNLOAD_SETTINGS: BrowserDownloadSettings = {
  folderPath: null,
  askWhere: false,
};

export type BrowserDownloadAction = "open" | "show" | "cancel" | "dismiss" | "retry";

export interface BrowserDownloadSettingsStore {
  load(): Promise<BrowserDownloadSettings>;
  save(settings: BrowserDownloadSettings): Promise<boolean>;
}

/** Minimal DownloadItem surface used by the manager (Electron 44 `DownloadItem`). */
export type DownloadItemLike = Pick<
  DownloadItem,
  | "getFilename"
  | "getSavePath"
  | "setSavePath"
  | "pause"
  | "resume"
  | "cancel"
  | "canResume"
  | "isPaused"
  | "getState"
  | "getPercentComplete"
  | "getReceivedBytes"
  | "getTotalBytes"
  | "getURL"
  | "on"
>;

export type BrowserDownloadSessionLike = Pick<Session, "on">;

export interface BrowserDownloadManagerDeps {
  getDefaultDownloadsDir(): string;
  settings?: BrowserDownloadSettings;
  settingsStore?: BrowserDownloadSettingsStore;
  isUsableDirectory?: (dir: string) => boolean;
  pathExists?: (candidate: string) => boolean;
  /**
   * Synchronous save dialog (Electron `dialog.showSaveDialogSync`).
   * Sync is required: `DownloadItem.setSavePath` is only available inside
   * the `will-download` callback (electron.d.ts), so an awaited async
   * dialog would call it too late. Returns "" on user cancel; may throw
   * on dialog failure (caller falls back to Downloads with a notice).
   */
  showSaveDialogSync?: (input: { window: BrowserWindow | null; defaultPath: string }) => string;
  resolveWindow?: (webContents: WebContents) => BrowserWindow | null;
  resolveBrowserId?: (webContents: WebContents) => string | null;
  /** Host (app window) WebContents id captured from the guest at will-download time. */
  resolveHostWebContentsId?: (webContents: WebContents) => number | null;
  emit?: (payload: BrowserDownloadEventPayload, hostWebContentsId?: number | null) => void;
  createId?: () => string;
  shell?: {
    openPath(path: string): Promise<string>;
    showItemInFolder(path: string): void;
  };
}

const DOWNLOAD_ACTIONS = new Set<string>(["open", "show", "cancel", "dismiss", "retry"]);
const MAX_DOWNLOAD_ID_LENGTH = 128;
const MAX_FOLDER_PATH_LENGTH = 4096;

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

export function readBrowserDownloadSettingsInput(input: unknown): BrowserDownloadSettings | null {
  if (!isPlainRecord(input) || !hasOnlyKeys(input, ["folderPath", "askWhere"])) {
    return null;
  }
  if (typeof input.askWhere !== "boolean") {
    return null;
  }
  if (input.folderPath === null) {
    return { folderPath: null, askWhere: input.askWhere };
  }
  if (
    typeof input.folderPath !== "string" ||
    input.folderPath.trim().length === 0 ||
    input.folderPath.length > MAX_FOLDER_PATH_LENGTH ||
    !path.isAbsolute(input.folderPath)
  ) {
    return null;
  }
  return { folderPath: input.folderPath, askWhere: input.askWhere };
}

export function readBrowserDownloadActionInput(
  input: unknown,
): { id: string; action: BrowserDownloadAction } | null {
  if (!isPlainRecord(input) || !hasOnlyKeys(input, ["id", "action"])) {
    return null;
  }
  if (
    typeof input.id !== "string" ||
    input.id.trim().length === 0 ||
    input.id.length > MAX_DOWNLOAD_ID_LENGTH ||
    typeof input.action !== "string" ||
    !DOWNLOAD_ACTIONS.has(input.action)
  ) {
    return null;
  }
  return { id: input.id, action: input.action as BrowserDownloadAction };
}

export function uniquifyDownloadPath(
  dir: string,
  filename: string,
  pathExists: (candidate: string) => boolean,
  reserved?: ReadonlySet<string>,
): string {
  const extension = path.extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  const isTaken = (candidate: string) => pathExists(candidate) || reserved?.has(candidate) === true;
  const first = path.join(dir, filename);
  if (!isTaken(first)) {
    return first;
  }
  for (let n = 1; ; n += 1) {
    const candidate = path.join(dir, `${stem} (${n})${extension}`);
    if (!isTaken(candidate)) {
      return candidate;
    }
  }
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw.trim());
  return base && base !== "." && base !== ".." ? base : "download";
}

interface TrackedDownload {
  id: string;
  partition: string;
  profileSlug: string | null;
  browserId: string | null;
  filename: string;
  item: DownloadItemLike;
  webContents: WebContents;
  savePath: string | null;
  notice: "folder-fallback" | null;
  status: BrowserDownloadStatus;
  terminal: boolean;
  hostWebContentsId: number | null;
}

export class BrowserDownloadManager {
  private settings: BrowserDownloadSettings;
  private readonly downloads = new Map<string, TrackedDownload>();
  private readonly reservedPaths = new Set<string>();

  constructor(private readonly deps: BrowserDownloadManagerDeps) {
    this.settings = deps.settings ?? { ...DEFAULT_BROWSER_DOWNLOAD_SETTINGS };
  }

  async loadSettings(): Promise<BrowserDownloadSettings> {
    if (this.deps.settingsStore) {
      this.settings = await this.deps.settingsStore.load();
    }
    return this.getSettings();
  }

  getSettings(): BrowserDownloadSettings {
    return { ...this.settings };
  }

  async setSettings(input: BrowserDownloadSettings): Promise<boolean> {
    const parsed = readBrowserDownloadSettingsInput(input);
    if (!parsed) {
      return false;
    }
    this.settings = parsed;
    if (this.deps.settingsStore) {
      return this.deps.settingsStore.save({ ...parsed });
    }
    return true;
  }

  getDownloadSavePath(id: string): string | null {
    return this.downloads.get(id)?.savePath ?? null;
  }

  listDownloads(): BrowserDownloadEventPayload[] {
    return [...this.downloads.values()].map((tracked) => this.toPayload(tracked));
  }

  handleWillDownload(item: DownloadItemLike, webContents: WebContents, partition: string): void {
    const parsed = parseBrowserPartition(partition);
    const tracked: TrackedDownload = {
      id: this.deps.createId?.() ?? randomUUID(),
      partition,
      profileSlug: parsed?.profileSlug ?? null,
      browserId: this.deps.resolveBrowserId?.(webContents) ?? null,
      filename: sanitizeFilename(item.getFilename()),
      item,
      webContents,
      savePath: null,
      notice: null,
      status: "downloading",
      terminal: false,
      hostWebContentsId: this.deps.resolveHostWebContentsId?.(webContents) ?? null,
    };
    this.downloads.set(tracked.id, tracked);

    item.on("updated", (_event, state) => {
      if (state === "interrupted") {
        tracked.status = item.isPaused() ? "paused" : "downloading";
      } else {
        tracked.status = item.isPaused() ? "paused" : "downloading";
      }
      this.emit(tracked);
    });
    item.on("done", (_event, state) => {
      this.reservedPaths.delete(tracked.savePath ?? "");
      if (state === "completed") {
        tracked.status = "completed";
        tracked.terminal = true;
        tracked.savePath = item.getSavePath() || tracked.savePath;
      } else if (state === "cancelled") {
        tracked.status = "cancelled";
        tracked.terminal = true;
      } else {
        tracked.status = "failed";
        tracked.terminal = true;
      }
      this.emit(tracked);
    });

    if (this.settings.askWhere && this.deps.showSaveDialogSync) {
      this.resolveAskWhereSync(tracked);
      return;
    }

    const targetDir = this.resolveTargetDir(tracked);
    const target = this.uniquify(targetDir, tracked.filename);
    tracked.savePath = target;
    this.reservedPaths.add(target);
    item.setSavePath(target);
    this.emit(tracked);
  }

  async act(input: {
    id: string;
    action: BrowserDownloadAction;
  }): Promise<{ ok: boolean; code: string }> {
    const tracked = this.downloads.get(input.id);
    if (!tracked) {
      return { ok: false, code: "not_found" };
    }
    switch (input.action) {
      case "open": {
        if (tracked.status !== "completed" || !tracked.savePath || !this.deps.shell) {
          return { ok: false, code: "not_completed" };
        }
        const error = await this.deps.shell.openPath(tracked.savePath);
        return error ? { ok: false, code: "open_failed" } : { ok: true, code: "opened" };
      }
      case "show": {
        if (tracked.status !== "completed" || !tracked.savePath || !this.deps.shell) {
          return { ok: false, code: "not_completed" };
        }
        this.deps.shell.showItemInFolder(tracked.savePath);
        return { ok: true, code: "shown" };
      }
      case "cancel": {
        if (tracked.terminal) {
          return { ok: false, code: "already_terminal" };
        }
        tracked.item.cancel();
        return { ok: true, code: "cancelling" };
      }
      case "dismiss": {
        if (!tracked.terminal) {
          return { ok: false, code: "not_terminal" };
        }
        this.downloads.delete(tracked.id);
        return { ok: true, code: "dismissed" };
      }
      case "retry": {
        return this.retryDownload(tracked);
      }
    }
  }

  private retryDownload(tracked: TrackedDownload): { ok: boolean; code: string } {
    if (!tracked.terminal || tracked.status === "completed") {
      return { ok: false, code: "not_retryable" };
    }
    if (tracked.item.canResume()) {
      tracked.terminal = false;
      tracked.status = "downloading";
      tracked.item.resume();
      this.emit(tracked);
      return { ok: true, code: "resumed" };
    }
    const downloadURL = (
      tracked.webContents as WebContents & {
        downloadURL?: (url: string) => void;
      }
    ).downloadURL;
    if (tracked.webContents.isDestroyed() || typeof downloadURL !== "function") {
      return { ok: false, code: "not_resumable" };
    }
    this.downloads.delete(tracked.id);
    downloadURL.call(tracked.webContents, tracked.item.getURL());
    return { ok: true, code: "restarted" };
  }

  /**
   * Ask-where, resolved synchronously inside the will-download callback:
   * `setSavePath` is only available there (electron.d.ts), so the dialog
   * must be the sync variant. User cancel (empty string) cancels the item
   * visibly; a dialog throw falls back to Downloads with a notice and
   * resumes — it never cancels silently.
   */
  private resolveAskWhereSync(tracked: TrackedDownload): void {
    const showSaveDialogSync = this.deps.showSaveDialogSync;
    if (!showSaveDialogSync) {
      return;
    }
    tracked.status = "waiting-for-location";
    this.emit(tracked);
    const fallbackDir = this.deps.getDefaultDownloadsDir();
    const defaultPath = this.uniquify(fallbackDir, tracked.filename);
    let chosen = "";
    let dialogFailed = false;
    try {
      chosen = showSaveDialogSync({
        window: this.deps.resolveWindow?.(tracked.webContents) ?? null,
        defaultPath,
      });
    } catch {
      dialogFailed = true;
    }
    // Re-check before touching the item: it may have been dismissed or
    // reached a terminal state while the dialog was up.
    if (!this.downloads.has(tracked.id) || tracked.terminal) {
      return;
    }
    if (dialogFailed) {
      tracked.notice = "folder-fallback";
      const target = this.uniquify(fallbackDir, tracked.filename);
      tracked.savePath = target;
      tracked.status = "downloading";
      this.reservedPaths.add(target);
      tracked.item.setSavePath(target);
      this.emit(tracked);
      return;
    }
    if (!chosen) {
      tracked.item.cancel();
      tracked.status = "cancelled";
      tracked.terminal = true;
      this.emit(tracked);
      return;
    }
    const dir = path.dirname(chosen);
    const filename = sanitizeFilename(path.basename(chosen));
    const target = this.uniquify(dir, filename);
    tracked.filename = filename;
    tracked.savePath = target;
    tracked.status = "downloading";
    this.reservedPaths.add(target);
    tracked.item.setSavePath(target);
    this.emit(tracked);
  }

  private resolveTargetDir(tracked: TrackedDownload): string {
    const configured = this.settings.folderPath;
    if (configured) {
      if (this.isUsableDirectory(configured)) {
        return configured;
      }
      tracked.notice = "folder-fallback";
    }
    return this.deps.getDefaultDownloadsDir();
  }

  private isUsableDirectory(dir: string): boolean {
    if (this.deps.isUsableDirectory) {
      try {
        return this.deps.isUsableDirectory(dir);
      } catch {
        return false;
      }
    }
    try {
      accessSync(dir, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private uniquify(dir: string, filename: string): string {
    const pathExists = this.deps.pathExists ?? ((candidate) => existsSync(candidate));
    return uniquifyDownloadPath(dir, filename, pathExists, this.reservedPaths);
  }

  private toPayload(tracked: TrackedDownload): BrowserDownloadEventPayload {
    const item = tracked.item;
    const rawPercent = item.getPercentComplete();
    const progressPercent = Number.isFinite(rawPercent)
      ? Math.min(100, Math.max(0, Math.round(rawPercent)))
      : 0;
    return {
      id: tracked.id,
      partition: tracked.partition,
      profileSlug: tracked.profileSlug,
      browserId: tracked.browserId,
      filename: tracked.filename,
      status: tracked.status,
      progressPercent: tracked.status === "waiting-for-location" ? 0 : progressPercent,
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes(),
      savePath: tracked.savePath,
      error: this.errorCodeFor(tracked),
      notice: tracked.notice,
      canResume: tracked.status === "failed" ? item.canResume() : false,
    };
  }

  private errorCodeFor(tracked: TrackedDownload): string | null {
    if (tracked.status !== "failed") {
      return null;
    }
    return tracked.item.getState() === "interrupted" ? "interrupted" : "failed";
  }

  private emit(tracked: TrackedDownload): void {
    this.deps.emit?.(this.toPayload(tracked), tracked.hostWebContentsId);
  }
}

const installedSessions = new WeakMap<object, Set<string>>();

/**
 * Installs `will-download` handling on one Paseo browser partition session.
 * Idempotent per (session, partition) — same shape as session-permissions.
 */
export function installBrowserDownloads(
  targetSession: BrowserDownloadSessionLike,
  partition: string,
  manager: BrowserDownloadManager,
): void {
  if (parseBrowserPartition(partition) === null) {
    throw new Error(`Cannot install browser downloads for non-Paseo partition: ${partition}`);
  }
  const installed = installedSessions.get(targetSession) ?? new Set<string>();
  if (installed.has(partition)) {
    return;
  }
  installed.add(partition);
  installedSessions.set(targetSession, installed);
  targetSession.on("will-download", (_event, item, webContents) => {
    manager.handleWillDownload(item, webContents, partition);
  });
}

/**
 * File-backed settings store (`<userData>/browser-downloads.json`).
 * The folder choice is a non-secret preference: path + ask-where flag only.
 * Corrupt files fall back to defaults instead of failing downloads.
 */
/**
 * Reads the persisted envelope written by `save` (`{version: 1, ...settings}`).
 * The version is validated strictly and stripped before the strict settings
 * parse, so a written file always roundtrips. Unknown versions are rejected
 * (caller falls back to defaults) instead of being silently misread.
 */
export function readPersistedBrowserDownloadSettings(raw: unknown): BrowserDownloadSettings | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const { version, ...rest } = raw;
  if (version !== undefined && version !== 1) {
    return null;
  }
  return readBrowserDownloadSettingsInput(rest);
}

export function createFileBrowserDownloadSettingsStore(
  userDataDir: string,
): BrowserDownloadSettingsStore {
  const file = path.join(userDataDir, "browser-downloads.json");
  return {
    async load(): Promise<BrowserDownloadSettings> {
      try {
        const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
        const parsed = readPersistedBrowserDownloadSettings(raw);
        return parsed ?? { ...DEFAULT_BROWSER_DOWNLOAD_SETTINGS };
      } catch {
        return { ...DEFAULT_BROWSER_DOWNLOAD_SETTINGS };
      }
    },
    async save(settings: BrowserDownloadSettings): Promise<boolean> {
      const parsed = readBrowserDownloadSettingsInput(settings);
      if (!parsed) {
        return false;
      }
      const temp = `${file}.${randomUUID()}`;
      try {
        writeFileSync(temp, JSON.stringify({ version: 1, ...parsed }), { mode: 0o600 });
        renameSync(temp, file);
        return true;
      } catch {
        return false;
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}
