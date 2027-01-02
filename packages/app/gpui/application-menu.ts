import type { MenuItemSpec } from "@react-native-gpui/core/desktop";

/** The part of the runtime's `Menu` this needs. */
interface ApplicationMenuHost {
  get(): Promise<{ items: MenuItemSpec[] }>;
  setApplicationMenu(items: MenuItemSpec[] | null): Promise<void>;
}

/** The runtime's `windowMenu` role without its Close item. */
const WINDOW_MENU: MenuItemSpec = {
  type: "submenu",
  label: "Window",
  items: [
    { type: "role", role: "minimize" },
    { type: "role", role: "zoom" },
    { type: "separator" },
    { type: "role", role: "toggleFullscreen" },
  ],
};

/**
 * The Developer commands that work in a release build. The runtime performs an
 * item with one of these ids itself. Its own `helpMenu` role is empty there.
 */
const RELEASE_HELP_MENU: MenuItemSpec = {
  type: "submenu",
  label: "Help",
  items: [
    {
      type: "submenu",
      label: "Developer",
      items: [
        { type: "item", id: "dev:reload", label: "Reload" },
        { type: "separator" },
        { type: "item", id: "dev:perfMonitor", label: "Toggle Perf Monitor" },
        { type: "item", id: "dev:captureTrace", label: "Capture 5s Performance Trace" },
        { type: "item", id: "dev:openTracesFolder", label: "Open Traces Folder" },
        { type: "separator" },
        { type: "item", id: "dev:toggleInspector", label: "Start JS Inspector (CDP)" },
        { type: "item", id: "dev:copyInspectorUrl", label: "Copy Inspector URL", enabled: false },
      ],
    },
  ],
};

// `get` spells keys as `secondary-h`, which `setApplicationMenu` rejects. An item
// with a role gets the same keys back from the role.
function withoutReportedKeys(item: MenuItemSpec): MenuItemSpec {
  if (item.type === "submenu") {
    return { ...item, items: item.items.map(withoutReportedKeys) };
  }
  if ("role" in item && "accelerator" in item) {
    const { accelerator: _, ...rest } = item;
    return rest;
  }
  return item;
}

/**
 * Adjusts the runtime's menu for Paseo.
 *
 * Window > Close comes out. The runtime binds Command+W (Control+W off macOS)
 * to that item and takes the press before the app hears it, and Paseo closes a
 * tab with those keys. Electron's macOS menu has no Close item either.
 *
 * A release build gets its own Help menu. A dev build keeps the runtime's, which
 * lists every Developer command.
 */
export async function installApplicationMenu(
  menu: ApplicationMenuHost,
  { dev }: { dev: boolean },
): Promise<void> {
  const { items } = await menu.get();

  await menu.setApplicationMenu(
    items.map((item) => {
      if (item.type === "role" && item.role === "windowMenu") {
        return WINDOW_MENU;
      }
      if (item.type === "role" && item.role === "helpMenu" && !dev) {
        return RELEASE_HELP_MENU;
      }
      return withoutReportedKeys(item);
    }),
  );
}
