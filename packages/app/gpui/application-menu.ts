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
 * Takes Window > Close out of the runtime's menu. The runtime binds Command+W
 * (Control+W off macOS) to that item and takes the press before the app hears
 * it, and Paseo closes a tab with those keys. Electron's macOS menu has no Close
 * item either.
 */
export async function installApplicationMenu(menu: ApplicationMenuHost): Promise<void> {
  const { items } = await menu.get();

  await menu.setApplicationMenu(
    items.map((item) =>
      item.type === "role" && item.role === "windowMenu" ? WINDOW_MENU : withoutReportedKeys(item),
    ),
  );
}
