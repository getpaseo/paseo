/**
 * A plugin's handle on the sidebar rows Settings > Sidebar lists. A facade over the same app
 * setting and model functions that page uses, so a plugin's change is the user's switch.
 */
import type { PluginSidebarItems, PluginSidebarItemsState } from "@getpaseo/plugin/client";
import { replaceEqualDeep, type QueryClient } from "@tanstack/react-query";
import { queryClient as appQueryClient } from "@/data/query-client";
import {
  loadAppSettingsFromStorage,
  saveAppSettings,
  type AppSettings,
} from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY, normalizeAppSettings } from "@/hooks/use-settings/storage";
import {
  resolveSidebarNavItems,
  setSidebarNavItemVisible,
  type SidebarSection,
} from "@/sidebar-nav/model";
import { pluginRegistry } from "../registry";
import { groupPluginSidebarItems } from "../sidebar-groups";
import type { InstalledPlugin } from "../types";

const PREFERENCE_FIELDS = {
  header: "sidebarNavItems",
  footer: "sidebarFooterItems",
} as const satisfies Record<SidebarSection, keyof AppSettings>;

const SECTIONS: readonly SidebarSection[] = ["header", "footer"];

interface SidebarItemsSources {
  queryClient: QueryClient;
  plugins: { subscribe(listener: () => void): () => void; getSnapshot(): InstalledPlugin[] };
}

// A function: the registry imports the client runtime, which imports this module, so
// `pluginRegistry` is not initialized while this module loads.
function productionSources(): SidebarItemsSources {
  return { queryClient: appQueryClient, plugins: pluginRegistry };
}

function resolveItems(settings: AppSettings, plugins: InstalledPlugin[], section: SidebarSection) {
  return resolveSidebarNavItems({
    section,
    pluginGroups: groupPluginSidebarItems(plugins, section),
    preferences: settings[PREFERENCE_FIELDS[section]],
  });
}

// No method reads `this`: plugins pass them around as plain functions.
export function createPluginSidebarItems(
  lifetime: AbortSignal,
  sources: SidebarItemsSources = productionSources(),
): PluginSidebarItems {
  const { queryClient, plugins } = sources;
  let last: PluginSidebarItemsState | null = null;

  function readSettings(): AppSettings {
    const stored = queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY);
    if (stored === undefined) {
      // The sidebar loads this query at startup; a plugin that reads first starts the load.
      void queryClient.prefetchQuery({
        queryKey: APP_SETTINGS_QUERY_KEY,
        queryFn: () => loadAppSettingsFromStorage(),
        staleTime: Infinity,
        gcTime: Infinity,
      });
    }
    return normalizeAppSettings(stored);
  }

  function get(): PluginSidebarItemsState {
    const settings = readSettings();
    const installed = plugins.getSnapshot();
    const [header, footer] = SECTIONS.map((section) =>
      resolveItems(settings, installed, section).map(({ key, visible }) => ({ key, visible })),
    );
    last = replaceEqualDeep(last, { header, footer });
    return last;
  }

  return Object.freeze({
    get,
    subscribe(listener) {
      if (lifetime.aborted) return () => {};
      let seen = get();
      const onChange = () => {
        const next = get();
        if (next === seen) return;
        seen = next;
        listener();
      };
      const releases = [
        plugins.subscribe(onChange),
        queryClient.getQueryCache().subscribe((event) => {
          if (event.query.queryHash === JSON.stringify(APP_SETTINGS_QUERY_KEY)) onChange();
        }),
      ];
      // A stopped plugin hears nothing more, as with every other subscription it holds.
      const stop = () => {
        lifetime.removeEventListener("abort", stop);
        for (const release of releases) release();
      };
      lifetime.addEventListener("abort", stop, { once: true });
      return stop;
    },
    async setVisible(key, visible) {
      const installed = plugins.getSnapshot();
      const section = SECTIONS.find((candidate) =>
        resolveItems(readSettings(), installed, candidate).some((item) => item.key === key),
      );
      if (!section) throw new Error(`No sidebar row has the key ${key}`);
      const field = PREFERENCE_FIELDS[section];
      await saveAppSettings({
        queryClient,
        updates: (current) => ({
          [field]: setSidebarNavItemVisible({
            items: resolveItems(current, installed, section),
            key,
            visible,
            previous: current[field],
          }),
        }),
      });
    },
  } satisfies PluginSidebarItems);
}
