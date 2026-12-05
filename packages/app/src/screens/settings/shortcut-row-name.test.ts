import { describe, expect, it } from "vitest";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import { buildShortcutSections, type ShortcutRow } from "@/core-actions";
import { menuNameFor, rowCountByAction } from "./shortcut-row-name";

const LINUX = { isMac: false, usesDesktopBindings: true };

function explorerRows(): ShortcutRow[] {
  const bindings = createRecordingCoreRegistries().keybindings.getBindings();
  return buildShortcutSections({ bindings, platform: LINUX, translate: (key) => key })
    .flatMap((section) => section.rows)
    .filter((row) => row.binding.actionId === "paseo/sidebar.toggle.right");
}

describe("a Settings → Shortcuts row's menu name", () => {
  it("tells an action's rows apart by their keys", () => {
    const rows = explorerRows();
    const counts = rowCountByAction(rows);

    const names = rows.map((row) => menuNameFor(row, counts, "non-mac"));

    expect(names[0]).toMatch(/\(Ctrl\+E\)$/);
    expect(names[1]).toMatch(/\(Ctrl\+`\)$/);
  });

  it("is just the label when the action has one row", () => {
    const bindings = createRecordingCoreRegistries().keybindings.getBindings();
    const rows = buildShortcutSections({ bindings, platform: LINUX, translate: (key) => key })
      .flatMap((section) => section.rows)
      .filter((row) => row.binding.actionId === "paseo/theme.cycle");

    expect(menuNameFor(rows[0], rowCountByAction(rows), "non-mac")).toBe(rows[0].label);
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
