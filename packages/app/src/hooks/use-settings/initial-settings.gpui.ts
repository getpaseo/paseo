import { APP_SETTINGS_KEY } from "./keys";
import { DEFAULT_CLIENT_SETTINGS, normalizeAppSettings, type AppSettings } from "./storage";

type SyncItemReader = (key: string) => string | null;

function loadSyncItemReader(): SyncItemReader | null {
  try {
    // GPUI Metro redirects `@react-native-async-storage/async-storage` to
    // `packages/app/gpui/adapters/async-storage.js`, which exposes `getItemSync`.
    const mod = require("@react-native-async-storage/async-storage") as {
      default?: { getItemSync?: SyncItemReader };
      getItemSync?: SyncItemReader;
    };
    const getItemSync = mod.getItemSync ?? mod.default?.getItemSync;
    return typeof getItemSync === "function" ? getItemSync : null;
  } catch {
    return null;
  }
}

export function resolveInitialAppSettings(readItemSync: SyncItemReader | null): AppSettings {
  if (!readItemSync) {
    return DEFAULT_CLIENT_SETTINGS;
  }
  try {
    const rawValue = readItemSync(APP_SETTINGS_KEY);
    if (rawValue === null) {
      return DEFAULT_CLIENT_SETTINGS;
    }
    const decoded: unknown = JSON.parse(rawValue);
    return normalizeAppSettings(decoded);
  } catch {
    // Missing/unreadable storage or corrupt JSON falls back cleanly; the background AsyncStorage
    // load will persist defaults, migrate legacy settings, or remove the corrupt entry.
    return DEFAULT_CLIENT_SETTINGS;
  }
}

let cachedInitialSettings: AppSettings | null = null;

export function getInitialAppSettings(): AppSettings {
  if (cachedInitialSettings === null) {
    cachedInitialSettings = resolveInitialAppSettings(loadSyncItemReader());
  }
  return cachedInitialSettings;
}
