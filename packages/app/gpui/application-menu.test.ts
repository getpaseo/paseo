import type { MenuItemSpec } from "@react-native-gpui/core/desktop";
import { describe, expect, it } from "vitest";
import { installApplicationMenu } from "./application-menu";

/** Stands in for the runtime's application menu. */
class FakeMenu {
  public items: MenuItemSpec[] = [];

  public async get() {
    return { appName: "Paseo" };
  }

  public async setApplicationMenu(items: MenuItemSpec[] | null) {
    this.items = items ?? [];
  }
}

function roles(items: MenuItemSpec[]): string[] {
  return items.flatMap((item) => {
    if (item.type === "submenu") return roles(item.items);
    return item.type === "role" ? [item.role] : [];
  });
}

describe.each(["macos", "linux"])("GPUI application menu on %s", (os) => {
  async function installedRoles() {
    const menu = new FakeMenu();
    await installApplicationMenu({ menu, os });
    return roles(menu.items);
  }

  // The runtime binds Command+W or Control+W to the `close` role, and its
  // `windowMenu` contains one.
  it("leaves the close-tab shortcut to the app", async () => {
    const installed = await installedRoles();

    expect(installed).not.toContain("close");
    expect(installed).not.toContain("windowMenu");
  });

  // Their shortcuts exist only while the menu has them.
  it("keeps editing and quitting", async () => {
    expect(await installedRoles()).toEqual(expect.arrayContaining(["editMenu", "quit"]));
  });
});
