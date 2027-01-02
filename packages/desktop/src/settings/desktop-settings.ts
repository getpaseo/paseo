import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import type { AppReleaseChannel } from "../features/app-update-types.js";

export type DesktopUpdateMode = "automatic" | "notify" | "off";

export interface DesktopSettings {
  releaseChannel: AppReleaseChannel;
  updates: {
    mode: DesktopUpdateMode;
  };
  notifications: {
    playSound: boolean;
  };
  daemon: {
    manageBuiltInDaemon: boolean;
    keepRunningAfterQuit: boolean;
  };
}

interface DesktopSettingsPatch {
  releaseChannel?: AppReleaseChannel;
  updates?: Partial<DesktopSettings["updates"]>;
  notifications?: Partial<DesktopSettings["notifications"]>;
  daemon?: Partial<DesktopSettings["daemon"]>;
}

export interface DesktopSettingsStore {
  get(): Promise<DesktopSettings>;
  patch(patch: unknown): Promise<DesktopSettings>;
  migrateLegacyRendererSettings(legacySettings: unknown): Promise<DesktopSettings>;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  releaseChannel: "stable",
  updates: {
    mode: "automatic",
  },
  notifications: {
    playSound: true,
  },
  daemon: {
    manageBuiltInDaemon: true,
    keepRunningAfterQuit: false,
  },
};

const DESKTOP_SETTINGS_FILENAME = "desktop-settings.json";

// Beta was retired for Nightly. A stored "beta" falls back to Stable, so former
// Beta users stay on Stable until they choose Nightly.
interface StoredDesktopSettings extends DesktopSettings {
  [key: string]: unknown;
}

interface PersistedDesktopSettingsDocument {
  version: 1;
  settings: StoredDesktopSettings;
  migrations: {
    legacyRendererSettingsImported: boolean;
    daemonStopOnQuitDefaultApplied: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coerceReleaseChannel(value: unknown): AppReleaseChannel | null {
  return value === "stable" || value === "nightly" ? value : null;
}

function coerceUpdateMode(value: unknown): DesktopUpdateMode | null {
  return value === "automatic" || value === "notify" || value === "off" ? value : null;
}

function coerceBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function parseStoredSettings(raw: unknown): StoredDesktopSettings {
  if (!isRecord(raw)) return buildDefaultSettings();
  const rawUpdates = isRecord(raw.updates) ? raw.updates : undefined;
  const rawNotifications = isRecord(raw.notifications) ? raw.notifications : undefined;
  const rawDaemon = isRecord(raw.daemon) ? raw.daemon : undefined;
  const releaseChannel =
    coerceReleaseChannel(raw.releaseChannel) ?? DEFAULT_DESKTOP_SETTINGS.releaseChannel;
  const updateMode =
    (rawUpdates ? coerceUpdateMode(rawUpdates.mode) : null) ??
    DEFAULT_DESKTOP_SETTINGS.updates.mode;
  const playSound =
    (rawNotifications ? coerceBoolean(rawNotifications.playSound) : null) ??
    DEFAULT_DESKTOP_SETTINGS.notifications.playSound;
  const manageBuiltInDaemon =
    (rawDaemon ? coerceBoolean(rawDaemon.manageBuiltInDaemon) : null) ??
    DEFAULT_DESKTOP_SETTINGS.daemon.manageBuiltInDaemon;
  const keepRunningAfterQuit =
    (rawDaemon ? coerceBoolean(rawDaemon.keepRunningAfterQuit) : null) ??
    DEFAULT_DESKTOP_SETTINGS.daemon.keepRunningAfterQuit;

  return {
    ...raw,
    releaseChannel,
    updates: {
      ...rawUpdates,
      mode: updateMode,
    },
    notifications: {
      ...rawNotifications,
      playSound,
    },
    daemon: {
      ...rawDaemon,
      manageBuiltInDaemon,
      keepRunningAfterQuit,
    },
  };
}

function parseMigrations(raw: unknown): PersistedDesktopSettingsDocument["migrations"] {
  if (!isRecord(raw)) {
    return {
      legacyRendererSettingsImported: false,
      daemonStopOnQuitDefaultApplied: false,
    };
  }
  return {
    ...raw,
    legacyRendererSettingsImported: coerceBoolean(raw.legacyRendererSettingsImported) ?? false,
    daemonStopOnQuitDefaultApplied: coerceBoolean(raw.daemonStopOnQuitDefaultApplied) ?? false,
  };
}

function parsePersistedDocument(raw: unknown): PersistedDesktopSettingsDocument {
  if (!isRecord(raw)) return buildDefaultDocument();
  return {
    ...raw,
    version: 1,
    settings: parseStoredSettings(raw.settings),
    migrations: parseMigrations(raw.migrations),
  };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

function buildDefaultSettings(): StoredDesktopSettings {
  return {
    releaseChannel: DEFAULT_DESKTOP_SETTINGS.releaseChannel,
    updates: { ...DEFAULT_DESKTOP_SETTINGS.updates },
    notifications: { ...DEFAULT_DESKTOP_SETTINGS.notifications },
    daemon: { ...DEFAULT_DESKTOP_SETTINGS.daemon },
  };
}

function buildDefaultDocument(): PersistedDesktopSettingsDocument {
  return {
    version: 1,
    settings: buildDefaultSettings(),
    migrations: {
      legacyRendererSettingsImported: false,
      daemonStopOnQuitDefaultApplied: true,
    },
  };
}

function toDesktopSettings(stored: StoredDesktopSettings): DesktopSettings {
  return {
    releaseChannel: stored.releaseChannel,
    updates: { mode: stored.updates.mode },
    notifications: { playSound: stored.notifications.playSound },
    daemon: {
      manageBuiltInDaemon: stored.daemon.manageBuiltInDaemon,
      keepRunningAfterQuit: stored.daemon.keepRunningAfterQuit,
    },
  };
}

function coerceDesktopSettingsPatch(input: unknown): DesktopSettingsPatch {
  if (!isRecord(input)) {
    return {};
  }

  const patch: DesktopSettingsPatch = {};
  const releaseChannel = coerceReleaseChannel(input.releaseChannel);
  if (releaseChannel) {
    patch.releaseChannel = releaseChannel;
  }

  if (isRecord(input.updates)) {
    const mode = coerceUpdateMode(input.updates.mode);
    if (mode) {
      patch.updates = { mode };
    }
  }

  if (isRecord(input.notifications)) {
    const playSound = coerceBoolean(input.notifications.playSound);
    if (playSound !== null) {
      patch.notifications = { playSound };
    }
  }

  if (isRecord(input.daemon)) {
    const daemonPatch: Partial<DesktopSettings["daemon"]> = {};
    const manageBuiltInDaemon = coerceBoolean(input.daemon.manageBuiltInDaemon);
    if (manageBuiltInDaemon !== null) {
      daemonPatch.manageBuiltInDaemon = manageBuiltInDaemon;
    }
    const keepRunningAfterQuit = coerceBoolean(input.daemon.keepRunningAfterQuit);
    if (keepRunningAfterQuit !== null) {
      daemonPatch.keepRunningAfterQuit = keepRunningAfterQuit;
    }
    if (Object.keys(daemonPatch).length > 0) {
      patch.daemon = daemonPatch;
    }
  }

  return patch;
}

function pickDesktopSettingsFromLegacyRendererSettings(
  legacySettings: unknown,
): DesktopSettingsPatch {
  if (!isRecord(legacySettings)) {
    return {};
  }

  const patch: DesktopSettingsPatch = {};
  const releaseChannel = coerceReleaseChannel(legacySettings.releaseChannel);
  if (releaseChannel) {
    patch.releaseChannel = releaseChannel;
  }

  const manageBuiltInDaemon = coerceBoolean(legacySettings.manageBuiltInDaemon);
  if (manageBuiltInDaemon !== null) {
    patch.daemon = { manageBuiltInDaemon };
  }

  return patch;
}

function mergeDesktopSettings(
  current: StoredDesktopSettings,
  patch: DesktopSettingsPatch,
): StoredDesktopSettings {
  return {
    ...current,
    releaseChannel: patch.releaseChannel ?? current.releaseChannel,
    updates: { ...current.updates, ...patch.updates },
    notifications: { ...current.notifications, ...patch.notifications },
    daemon: { ...current.daemon, ...patch.daemon },
  };
}

function hasLegacyRendererOwnedPatch(patch: DesktopSettingsPatch): boolean {
  return patch.releaseChannel !== undefined || patch.daemon?.manageBuiltInDaemon !== undefined;
}

function applyDaemonStopOnQuitDefault(
  document: PersistedDesktopSettingsDocument,
): PersistedDesktopSettingsDocument {
  return {
    ...document,
    settings: {
      ...document.settings,
      daemon: {
        ...document.settings.daemon,
        keepRunningAfterQuit: DEFAULT_DESKTOP_SETTINGS.daemon.keepRunningAfterQuit,
      },
    },
    migrations: { ...document.migrations, daemonStopOnQuitDefaultApplied: true },
  };
}

export function createDesktopSettingsStore({
  userDataPath,
}: {
  userDataPath: string;
}): DesktopSettingsStore {
  const filePath = path.join(userDataPath, DESKTOP_SETTINGS_FILENAME);
  let cachedDocument: PersistedDesktopSettingsDocument | null = null;
  let operationQueue: Promise<void> = Promise.resolve();

  function enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = operationQueue.then(operation, operation);
    operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function writeDocument(document: PersistedDesktopSettingsDocument): Promise<void> {
    await mkdir(userDataPath, { recursive: true });
    const tempFilePath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    await writeFile(tempFilePath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    await rename(tempFilePath, filePath);
    cachedDocument = document;
  }

  async function loadDocumentUnlocked({
    recoverUnreadable = false,
  } = {}): Promise<PersistedDesktopSettingsDocument> {
    if (cachedDocument) {
      return cachedDocument;
    }

    let document: PersistedDesktopSettingsDocument;
    try {
      const raw = await readFile(filePath, "utf8");
      document = parsePersistedDocument(JSON.parse(raw));
    } catch (error) {
      if (error instanceof SyntaxError) {
        // Corrupt JSON must not brick startup forever: quarantine the original
        // bytes for inspection and fall back to defaults. I/O errors below stay
        // fail-closed (except ENOENT and the legacy-migration recovery path).
        const quarantinePath = `${filePath}.corrupt-${Date.now()}-${randomUUID()}`;
        try {
          await rename(filePath, quarantinePath);
        } catch (renameError) {
          if (!isNodeError(renameError) || renameError.code !== "ENOENT") {
            throw renameError;
          }
        }
        const defaults = buildDefaultDocument();
        await writeDocument(defaults);
        return defaults;
      }
      if (!recoverUnreadable && (!isNodeError(error) || error.code !== "ENOENT")) {
        throw error;
      }
      const defaults = buildDefaultDocument();
      await writeDocument(defaults);
      return defaults;
    }

    if (!document.migrations.daemonStopOnQuitDefaultApplied) {
      const migrated = applyDaemonStopOnQuitDefault(document);
      await writeDocument(migrated);
      return migrated;
    }

    cachedDocument = document;
    return document;
  }

  return {
    async get(): Promise<DesktopSettings> {
      const document = await enqueueOperation(() => loadDocumentUnlocked());
      return toDesktopSettings(document.settings);
    },

    async patch(patch: unknown): Promise<DesktopSettings> {
      return enqueueOperation(async () => {
        const current = await loadDocumentUnlocked();
        const coercedPatch = coerceDesktopSettingsPatch(patch);
        const next = mergeDesktopSettings(current.settings, coercedPatch);
        await writeDocument({
          ...current,
          settings: next,
          migrations: {
            ...current.migrations,
            legacyRendererSettingsImported:
              current.migrations.legacyRendererSettingsImported ||
              hasLegacyRendererOwnedPatch(coercedPatch),
          },
        });
        return toDesktopSettings(next);
      });
    },

    async migrateLegacyRendererSettings(legacySettings: unknown): Promise<DesktopSettings> {
      return enqueueOperation(async () => {
        const current = await loadDocumentUnlocked({ recoverUnreadable: true });
        if (current.migrations.legacyRendererSettingsImported) {
          return toDesktopSettings(current.settings);
        }

        const next = mergeDesktopSettings(
          current.settings,
          pickDesktopSettingsFromLegacyRendererSettings(legacySettings),
        );
        await writeDocument({
          ...current,
          settings: next,
          migrations: {
            ...current.migrations,
            legacyRendererSettingsImported: true,
          },
        });
        return toDesktopSettings(next);
      });
    },
  };
}
