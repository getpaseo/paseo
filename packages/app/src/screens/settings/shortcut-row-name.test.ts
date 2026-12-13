import { describe, expect, it } from "vitest";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import { buildShortcutSections, type ShortcutRow } from "@/core-actions";
import { UNASSIGNED_COMBO } from "@/keyboard/shortcut-override-store";
import { menuNamesByRow } from "./shortcut-row-name";

const LINUX = { isMac: false, usesDesktopBindings: true };

function explorerRows(): ShortcutRow[] {
  const bindings = createRecordingCoreRegistries().keybindings.getBindings();
  return buildShortcutSections({ bindings, platform: LINUX, translate: (key) => key })
    .flatMap((section) => section.rows)
    .filter((row) => row.binding.actionId === "paseo/sidebar.toggle.right");
}

describe("a Settings → Shortcuts row's menu name", () => {
  it("numbers an action's rows and adds the keys each has", () => {
    const rows = explorerRows();

    const names = menuNamesByRow(rows, "non-mac");

    expect([...names.values()]).toEqual([
      "settings.shortcuts.help.toggleRightSidebar (1/2, Ctrl+E)",
      "settings.shortcuts.help.toggleRightSidebar (2/2, Ctrl+`)",
    ]);
  });

  it("stays distinct when a key moves from one row to the other", () => {
    const core = createRecordingCoreRegistries({
      "sidebar-toggle-right-ctrl-e-non-mac": "Ctrl+Backquote",
      "sidebar-toggle-right-ctrl-backquote": "Ctrl+E",
    });
    const rows = buildShortcutSections({
      bindings: core.keybindings.getBindings(),
      platform: LINUX,
      translate: (key) => key,
    })
      .flatMap((section) => section.rows)
      .filter((row) => row.binding.actionId === "paseo/sidebar.toggle.right");

    const names = [...menuNamesByRow(rows, "non-mac").values()];

    expect(new Set(names).size).toBe(2);
  });

  it("stays distinct when both rows are unassigned", () => {
    const core = createRecordingCoreRegistries({
      "sidebar-toggle-right-ctrl-e-non-mac": UNASSIGNED_COMBO,
      "sidebar-toggle-right-ctrl-backquote": UNASSIGNED_COMBO,
    });
    const rows = buildShortcutSections({
      bindings: core.keybindings.getBindings(),
      platform: LINUX,
      translate: (key) => key,
    })
      .flatMap((section) => section.rows)
      .filter((row) => row.binding.actionId === "paseo/sidebar.toggle.right");

    const names = [...menuNamesByRow(rows, "non-mac").values()];

    expect(new Set(names).size).toBe(2);
  });

  it("is just the label when the action has one row", () => {
    const bindings = createRecordingCoreRegistries().keybindings.getBindings();
    const rows = buildShortcutSections({ bindings, platform: LINUX, translate: (key) => key })
      .flatMap((section) => section.rows)
      .filter((row) => row.binding.actionId === "paseo/theme.cycle");

    expect(menuNamesByRow(rows, "non-mac").get(rows[0].id)).toBe(rows[0].label);
  });
});

describe("shortcut row ids", () => {
  it("never repeat when a plugin names a binding after another action", () => {
    const core = createRecordingCoreRegistries();
    core.actions.registerAction({ id: "plugin-x/open", title: "Open" });
    core.actions.registerAction({ id: "plugin-x/refresh", title: "Refresh" });
    for (const [id, actionId, combo] of [
      ["plugin-x/open", "plugin-x/open", "Mod+Shift+O"],
      ["plugin-x/refresh", "plugin-x/open", "Mod+Shift+P"],
      ["plugin-x/refresh.primary", "plugin-x/refresh", "Mod+Shift+R"],
    ] as const) {
      core.keybindings.registerBinding({ id, actionId, combo });
    }
    const sections = buildShortcutSections({
      bindings: core.keybindings.getBindings(),
      platform: LINUX,
      translate: (key) => key,
      sections: [
        {
          id: "plugin:x",
          title: "X",
          rows: [
            { actionId: "plugin-x/open", label: "Open" },
            { actionId: "plugin-x/refresh", label: "Refresh" },
          ],
        },
      ],
    });

    const ids = sections.flatMap((section) => section.rows).map((row) => row.id);

    expect(new Set(ids).size).toBe(ids.length);
  });
});
