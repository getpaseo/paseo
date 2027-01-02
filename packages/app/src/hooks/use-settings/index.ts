import { useCallback, useMemo } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useLocalQuery } from "@/data/query";
import { queryClient as appQueryClient } from "@/data/query-client";
import type { AppLanguage } from "@/i18n/locales";
import {
  DEFAULT_DESKTOP_SETTINGS,
  loadDesktopSettings,
  migrateLegacyDesktopSettings,
  useDesktopSettings,
} from "@/desktop/settings/desktop-settings";
import { isElectronRuntime } from "@/desktop/host";
import { getInitialAppSettings } from "./initial-settings";
import {
  APP_SETTINGS_KEY,
  DEFAULT_APP_SETTINGS,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_CONTENT_FONT_SIZE,
  DEFAULT_CONTENT_MAX_WIDTH,
  DEFAULT_TERMINAL_SCROLLBACK_LINES,
  DEFAULT_UI_BASE_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_CONTENT_FONT_SIZE,
  MAX_TERMINAL_SCROLLBACK_LINES,
  MAX_UI_BASE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_CONTENT_FONT_SIZE,
  MIN_TERMINAL_SCROLLBACK_LINES,
  MIN_UI_BASE_FONT_SIZE,
  createAppSettingsQueryOptions,
  loadAppSettingsFromStorage as loadAppSettingsFromStoragePure,
  loadSettingsFromStorage as loadSettingsFromStoragePure,
  normalizeAppSettings,
  parseClampedFontSize,
  parseTerminalScrollbackLines,
  resetAppSettings as resetAppSettingsPure,
  resolveContentMaxWidth,
  sanitizeFontFamily,
  saveAppSettings as saveAppSettingsPure,
  type AppSettings,
  type AppSettingsUpdate,
  type ChatDisplay,
  type ContentWidthPreset,
  type OpenInSidePanePreferences,
  type PullRequestOpenLocation,
  type DesktopSettingsBridge,
  type KeyValueStorage,
  type ReleaseChannel,
  type SendBehavior,
  type SendShortcut,
  type ServiceUrlBehavior,
  type Settings,
  type SidebarWorkspaceTrailing,
  type SettingsDeps,
  type WorkspaceTitleSource,
} from "./storage";

export {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
export {
  APP_SETTINGS_KEY,
  DEFAULT_APP_SETTINGS,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_CONTENT_FONT_SIZE,
  DEFAULT_CONTENT_MAX_WIDTH,
  DEFAULT_TERMINAL_SCROLLBACK_LINES,
  DEFAULT_UI_BASE_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_CONTENT_FONT_SIZE,
  MAX_TERMINAL_SCROLLBACK_LINES,
  MAX_UI_BASE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_CONTENT_FONT_SIZE,
  MIN_TERMINAL_SCROLLBACK_LINES,
  MIN_UI_BASE_FONT_SIZE,
  parseClampedFontSize,
  parseTerminalScrollbackLines,
  resolveContentMaxWidth,
  sanitizeFontFamily,
};
export type {
  AppSettings,
  AppSettingsUpdate,
  ChatDisplay,
  ContentWidthPreset,
  AppLanguage,
  OpenInSidePanePreferences,
  PullRequestOpenLocation,
  DesktopSettingsBridge,
  KeyValueStorage,
  ReleaseChannel,
  SendBehavior,
  SendShortcut,
  ServiceUrlBehavior,
  Settings,
  SettingsDeps,
  SidebarWorkspaceTrailing,
  WorkspaceTitleSource,
};

/**
 * Split a `Settings` patch into the part the app owns. The two halves persist to different
 * places (AsyncStorage vs the Electron settings bridge), and the app's half is exactly the
 * key set of `DEFAULT_CLIENT_SETTINGS` — reading the keys off it means a new app setting
 * flows through here without anyone remembering to widen a hand-written list.
 */
function pickDefinedAppSettings(updates: Partial<Settings>): Partial<AppSettings> {
  const appUpdates: Partial<AppSettings> = {};
  for (const key of Object.keys(DEFAULT_CLIENT_SETTINGS) as (keyof AppSettings)[]) {
    const value = updates[key];
    if (value !== undefined) {
      Object.assign(appUpdates, { [key]: value });
    }
  }
  return appUpdates;
}

const productionDeps: SettingsDeps = {
  storage: AsyncStorage,
  desktop: {
    isElectron: isElectronRuntime,
    loadDesktopSettings,
    migrateLegacyDesktopSettings,
  },
};

export interface UseAppSettingsReturn {
  settings: AppSettings;
  isLoading: boolean;
  error: unknown;
  updateSettings: (updates: AppSettingsUpdate) => Promise<void>;
  resetSettings: () => Promise<void>;
}

export interface UseSettingsReturn {
  settings: Settings;
  isLoading: boolean;
  error: unknown;
  updateSettings: (updates: Partial<Settings>) => Promise<void>;
  resetSettings: () => Promise<void>;
}

type SettingsSelector<TSelected> = (settings: Settings) => TSelected;

export function useAppSettings(): UseAppSettingsReturn {
  const queryClient = useQueryClient();
  const initialSettings = getInitialAppSettings();
  const queryOptions = useMemo(
    () =>
      createAppSettingsQueryOptions({
        initialSettings,
        queryFn: ({ signal }) => loadAppSettingsFromStorage(undefined, { signal }),
      }),
    [initialSettings],
  );
  const { data, isPending, error } = useLocalQuery(queryOptions);

  const updateSettings = useCallback(
    async (updates: AppSettingsUpdate) => {
      try {
        await saveAppSettings({ queryClient, updates });
      } catch (err) {
        console.error("[AppSettings] Failed to save settings:", err);
        throw err;
      }
    },
    [queryClient],
  );

  const resetSettings = useCallback(async () => {
    try {
      await resetAppSettingsPure({ queryClient, deps: productionDeps });
    } catch (err) {
      console.error("[AppSettings] Failed to reset settings:", err);
      throw err;
    }
  }, [queryClient]);
  const settings = useMemo(() => normalizeAppSettings(data), [data]);

  return {
    settings,
    isLoading: isPending,
    error: error ?? null,
    updateSettings,
    resetSettings,
  };
}

function selectSendShortcut(settings: AppSettings): SendShortcut {
  return normalizeAppSettings(settings).sendShortcut;
}

/**
 * The Send shortcut from the app's own query cache. For trees under another `QueryClientProvider`,
 * such as plugin components, where `useAppSettings` would read that provider's separate cache.
 * Selects the one setting, so other settings changes do not re-render the caller.
 */
export function useSendShortcutFromAppCache(): SendShortcut {
  const { data } = useQuery(
    {
      queryKey: APP_SETTINGS_QUERY_KEY,
      queryFn: () => loadAppSettingsFromStorage(),
      staleTime: Infinity,
      gcTime: Infinity,
      select: selectSendShortcut,
    },
    appQueryClient,
  );
  return data ?? DEFAULT_CLIENT_SETTINGS.sendShortcut;
}

export function useSettings(): UseSettingsReturn;
export function useSettings<TSelected>(selector: SettingsSelector<TSelected>): TSelected;
export function useSettings<TSelected>(
  selector?: SettingsSelector<TSelected>,
): UseSettingsReturn | TSelected {
  const appSettings = useAppSettings();
  const desktopSettings = useDesktopSettings();

  const updateSettings = useCallback(
    async (updates: Partial<Settings>) => {
      const appUpdates = pickDefinedAppSettings(updates);
      const promises: Promise<void>[] = [];
      if (Object.keys(appUpdates).length > 0) {
        promises.push(appSettings.updateSettings(appUpdates));
      }

      if (isElectronRuntime()) {
        const desktopUpdates: Parameters<typeof desktopSettings.updateSettings>[0] = {};
        if (updates.manageBuiltInDaemon !== undefined) {
          desktopUpdates.daemon = {
            manageBuiltInDaemon: updates.manageBuiltInDaemon,
          };
        }
        if (updates.releaseChannel !== undefined) {
          desktopUpdates.releaseChannel = updates.releaseChannel;
        }
        if (Object.keys(desktopUpdates).length > 0) {
          promises.push(desktopSettings.updateSettings(desktopUpdates));
        }
      }

      await Promise.all(promises);
    },
    [appSettings, desktopSettings],
  );

  const resetSettings = useCallback(async () => {
    const resets: Promise<void>[] = [appSettings.resetSettings()];
    if (isElectronRuntime()) {
      resets.push(desktopSettings.updateSettings(DEFAULT_DESKTOP_SETTINGS));
    }
    await Promise.all(resets);
  }, [appSettings, desktopSettings]);

  const settings = {
    ...DEFAULT_APP_SETTINGS,
    ...appSettings.settings,
    manageBuiltInDaemon: desktopSettings.settings.daemon.manageBuiltInDaemon,
    releaseChannel: desktopSettings.settings.releaseChannel,
  };

  if (selector) {
    return selector(settings);
  }

  return {
    settings,
    isLoading: appSettings.isLoading || desktopSettings.isLoading,
    error: appSettings.error ?? desktopSettings.error,
    updateSettings,
    resetSettings,
  };
}

export async function persistAppSettings(updates: Partial<AppSettings>): Promise<void> {
  await saveAppSettings({ queryClient: appQueryClient, updates });
}

export async function saveAppSettings(input: {
  queryClient: QueryClient;
  updates: AppSettingsUpdate;
  deps?: SettingsDeps;
}): Promise<void> {
  await saveAppSettingsPure({
    queryClient: input.queryClient,
    updates: input.updates,
    deps: input.deps ?? productionDeps,
  });
}

export async function loadAppSettingsFromStorage(
  deps?: SettingsDeps,
  options?: { signal?: AbortSignal },
): Promise<AppSettings> {
  return loadAppSettingsFromStoragePure(deps ?? productionDeps, options);
}

export async function loadSettingsFromStorage(deps?: SettingsDeps): Promise<Settings> {
  return loadSettingsFromStoragePure(deps ?? productionDeps);
}
