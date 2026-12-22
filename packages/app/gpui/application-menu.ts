import type { MenuItemSpec } from "@react-native-gpui/core/desktop";

/** The part of the runtime's `Menu` this needs. */
interface ApplicationMenuHost {
  get(): Promise<{ appName: string }>;
  setApplicationMenu(items: MenuItemSpec[] | null): Promise<void>;
}

const SEPARATOR: MenuItemSpec = { type: "separator" };

/**
 * Replaces the runtime's default menu with the same menu minus Window > Close.
 * The runtime binds Command+W (Control+W off macOS) to that item and takes the
 * press before the app hears it, and Paseo closes a tab with those keys.
 * Electron's macOS menu has no Close item either.
 */
export async function installApplicationMenu({
  menu,
  os,
}: {
  menu: ApplicationMenuHost;
  os: string;
}): Promise<void> {
  const { appName } = await menu.get();

  await menu.setApplicationMenu([
    {
      type: "submenu",
      label: appName,
      items: [
        { type: "role", role: "about", label: `About ${appName}` },
        SEPARATOR,
        ...(os === "macos"
          ? [{ type: "role" as const, role: "services" as const }, SEPARATOR]
          : []),
        { type: "role", role: "hide", label: `Hide ${appName}` },
        { type: "role", role: "hideOthers" },
        { type: "role", role: "showAll" },
        SEPARATOR,
        { type: "role", role: "quit", label: `Quit ${appName}` },
      ],
    },
    { type: "role", role: "editMenu" },
    {
      type: "submenu",
      label: "Window",
      items: [
        { type: "role", role: "minimize" },
        { type: "role", role: "zoom" },
        SEPARATOR,
        { type: "role", role: "toggleFullscreen" },
      ],
    },
    { type: "role", role: "helpMenu" },
  ]);
}
