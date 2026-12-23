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

it("drops Close from the Window menu and keeps the runtime's other entries", async () => {
  const menu = new FakeMenu([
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

  await installApplicationMenu(menu);

  expect(menu.items).toEqual([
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
    { type: "role", role: "helpMenu" },
  ]);
});
