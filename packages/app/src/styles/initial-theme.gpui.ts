import { applyAppearanceToTheme } from "@/appearance/apply";
import { APP_SETTINGS_KEY } from "@/hooks/use-settings/keys";
import {
  DEFAULT_CLIENT_SETTINGS,
  normalizeAppSettings,
  resolveContentMaxWidth,
  type AppSettings,
} from "@/hooks/use-settings/storage";
import { buildPluginTheme } from "@/plugins/themes/palette";
import type { InitialThemeResolution, InitialUnistylesSettings } from "./initial-theme";
import {
  DEFAULT_THEME_PREFERENCE,
  isSystemThemePreference,
  PLUGIN_THEME_NAMES,
  PLUGIN_THEME_PREFERENCE,
  REGISTERED_THEMES,
  SYSTEM_DARK_THEMES,
  THEME_TO_UNISTYLES,
  type Theme,
} from "./theme";

export type { InitialThemeResolution, InitialUnistylesSettings } from "./initial-theme";

export interface GpuiSyncStorageReader {
  appDataDir: string;
  hashKey: (key: string) => string;
  readFileSync: (filePath: string) => string;
}

interface AsyncStoragePathModule {
  getAsyncStorageFilePath: (appDataDir: string, hashedKey: string) => string;
  parseAsyncStorageRecord: (raw: string) => string | null;
}

// Keep storage path/envelope format owned by `gpui/adapters/async-storage-path.js` so this seam
// never drifts from the async adapter. Loaded lazily so Node/Vitest tests can pass a reader.
function loadAsyncStoragePath(): AsyncStoragePathModule {
  return require("../../gpui/adapters/async-storage-path") as AsyncStoragePathModule;
}

function loadGpuiStorageReader(): GpuiSyncStorageReader | null {
  try {
    // Only the GPUI Metro build installs `@react-native-gpui/fs` and `NativePaseoDesktop`.
    const fsModule = require("@react-native-gpui/fs") as {
      default?: { readFileSync?: (filePath: string, encoding: string) => string };
      paths?: { appData?: string };
    };
    const desktopModule = require("../../gpui/desktop/src/NativePaseoDesktop") as {
      default?: { sha256?: (text: string) => string };
      sha256?: (text: string) => string;
    };
    const readFileSync = fsModule.default?.readFileSync;
    const appDataDir = fsModule.paths?.appData;
    const sha256 = desktopModule.default?.sha256 ?? desktopModule.sha256;
    if (
      typeof readFileSync !== "function" ||
      typeof appDataDir !== "string" ||
      appDataDir.length === 0 ||
      typeof sha256 !== "function"
    ) {
      return null;
    }
    return {
      appDataDir,
      hashKey: sha256,
      readFileSync: (filePath) => readFileSync(filePath, "utf8"),
    };
  } catch {
    return null;
  }
}

function readInitialAppSettings(reader: GpuiSyncStorageReader | null): AppSettings {
  if (!reader) {
    return DEFAULT_CLIENT_SETTINGS;
  }
  try {
    const { getAsyncStorageFilePath, parseAsyncStorageRecord } = loadAsyncStoragePath();
    const filePath = getAsyncStorageFilePath(reader.appDataDir, reader.hashKey(APP_SETTINGS_KEY));
    const rawFile = reader.readFileSync(filePath);
    const rawValue = parseAsyncStorageRecord(rawFile);
    if (rawValue === null) {
      return DEFAULT_CLIENT_SETTINGS;
    }
    const decoded: unknown = JSON.parse(rawValue);
    return normalizeAppSettings(decoded);
  } catch {
    // Missing file (ENOENT) on first launch or corrupt JSON falls back cleanly; the background
    // AsyncStorage load will persist defaults or remove the corrupt entry.
    return DEFAULT_CLIENT_SETTINGS;
  }
}

function buildInitialThemes(
  settings: AppSettings,
): Pick<InitialThemeResolution, "themes" | "unistylesSettings"> {
  const mutableThemes: Record<keyof typeof REGISTERED_THEMES, Theme> = { ...REGISTERED_THEMES };
  let unistylesSettings: InitialUnistylesSettings;

  if (settings.theme === PLUGIN_THEME_PREFERENCE && settings.pluginThemeSnapshot !== null) {
    const pluginTheme = buildPluginTheme(settings.pluginThemeSnapshot.contribution);
    const themeName = PLUGIN_THEME_NAMES[pluginTheme.colorScheme];
    mutableThemes[themeName] = pluginTheme;
    unistylesSettings = { adaptiveThemes: false, initialTheme: themeName };
  } else {
    const builtInPreference =
      settings.theme === PLUGIN_THEME_PREFERENCE ? DEFAULT_THEME_PREFERENCE : settings.theme;
    if (isSystemThemePreference(builtInPreference)) {
      mutableThemes.dark = SYSTEM_DARK_THEMES[builtInPreference];
      unistylesSettings = { adaptiveThemes: true };
    } else {
      unistylesSettings = {
        adaptiveThemes: false,
        initialTheme: THEME_TO_UNISTYLES[builtInPreference],
      };
    }
  }

  const appearanceInput = {
    uiFontFamily: settings.uiFontFamily,
    monoFontFamily: settings.monoFontFamily,
    uiBaseFontSize: settings.uiBaseFontSize,
    contentFontSize: settings.contentFontSize,
    codeFontSize: settings.codeFontSize,
    contentMaxWidth: resolveContentMaxWidth(settings),
    syntaxTheme: settings.syntaxTheme,
  };
  const themes = Object.fromEntries(
    Object.entries(mutableThemes).map(([key, theme]) => [
      key,
      applyAppearanceToTheme(theme, appearanceInput),
    ]),
  ) as typeof REGISTERED_THEMES;

  return { themes, unistylesSettings };
}

export function resolveInitialTheme(reader: GpuiSyncStorageReader | null): InitialThemeResolution {
  const initialSettings = readInitialAppSettings(reader);
  const { themes, unistylesSettings } = buildInitialThemes(initialSettings);
  return { themes, unistylesSettings, initialSettings };
}

let cachedResolution: InitialThemeResolution | null = null;

export function getInitialThemeResolution(): InitialThemeResolution {
  if (cachedResolution === null) {
    cachedResolution = resolveInitialTheme(loadGpuiStorageReader());
  }
  return cachedResolution;
}
