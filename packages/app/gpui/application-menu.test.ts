import type { MenuItemSpec } from "@react-native-gpui/core/desktop";
import { expect, it } from "vitest";
import { installApplicationMenu } from "./application-menu";

/** Stands in for the runtime's application menu. */
class FakeMenu {
  public constructor(public items: MenuItemSpec[]) {}

  public async get() {
    return { items: this.items };
  }

  public async setApplicationMenu(items: MenuItemSpec[] | null) {
    this.items = items ?? [];
  }
}

function runtimeMenu() {
  return new FakeMenu([
    {
      type: "submenu",
      label: "Paseo",
      items: [
        { type: "item", id: "role:hide", label: "Hide", role: "hide", accelerator: "secondary-h" },
        { type: "separator" },
        { type: "item", id: "role:quit", label: "Quit", role: "quit", accelerator: "secondary-q" },
      ],
    },
    { type: "role", role: "editMenu" },
    // The runtime expands this role to a menu with Close, bound to Command+W or Control+W.
    { type: "role", role: "windowMenu" },
    { type: "role", role: "helpMenu" },
  ]);
}

const APP_EDIT_AND_WINDOW_MENUS: MenuItemSpec[] = [
  {
    type: "submenu",
    label: "Paseo",
    items: [
      { type: "item", id: "role:hide", label: "Hide", role: "hide" },
      { type: "separator" },
      { type: "item", id: "role:quit", label: "Quit", role: "quit" },
    ],
  },
  { type: "role", role: "editMenu" },
  {
    type: "submenu",
    label: "Window",
    items: [
      { type: "role", role: "minimize" },
      { type: "role", role: "zoom" },
      { type: "separator" },
      { type: "role", role: "toggleFullscreen" },
    ],
  },
];

it("offers only Reload and the perf monitor under Help in a release build", async () => {
  const menu = runtimeMenu();

  await installApplicationMenu(menu, { dev: false });

  expect(menu.items).toEqual([
    ...APP_EDIT_AND_WINDOW_MENUS,
    {
      type: "submenu",
      label: "Help",
      items: [
        {
          type: "submenu",
          label: "Developer",
          items: [
            { type: "item", id: "dev:reload", label: "Reload" },
            { type: "item", id: "dev:perfMonitor", label: "Toggle Perf Monitor" },
          ],
        },
      ],
    },
  ]);
});

it("leaves the Help menu to the runtime in a dev build", async () => {
  const menu = runtimeMenu();

  await installApplicationMenu(menu, { dev: true });

  expect(menu.items).toEqual([...APP_EDIT_AND_WINDOW_MENUS, { type: "role", role: "helpMenu" }]);
});

// Reload runs the bundle again, and the native menu keeps what the last run set.
it("keeps the release menu when installed again after a reload", async () => {
  const menu = runtimeMenu();
  await installApplicationMenu(menu, { dev: false });
  const installed = structuredClone(menu.items);

  await installApplicationMenu(menu, { dev: false });

  expect(menu.items).toEqual(installed);
});
