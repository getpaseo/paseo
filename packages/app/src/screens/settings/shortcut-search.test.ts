import { describe, expect, it } from "vitest";
import { buildShortcutSections, createCoreRegistries } from "@/core-actions";
import { UNASSIGNED_COMBO, type ShortcutOverrides } from "@/keyboard/shortcut-override-store";
import {
  holdShortcut,
  NO_SHORTCUT_SEARCH,
  searchShortcuts,
  visibleShortcutSections,
} from "./shortcut-search";

const COMMAND_CENTER = "command-center-toggle-cmd-k-mac";
const NEW_WORKSPACE = "workspace-new-cmd-n-mac";

function sections(overrides: ShortcutOverrides = {}) {
  const { keybindings } = createCoreRegistries();
  keybindings.setOverrides(overrides);
  return buildShortcutSections({
    bindings: keybindings.getBindings(),
    platform: { isMac: true, usesDesktopBindings: true },
    translate: (key) => key,
  });
}

function search(query: string, overrides?: ShortcutOverrides) {
  return searchShortcuts({ sections: sections(overrides), query, shortcutOs: "mac" });
}

function visibleBindings(current: ReturnType<typeof search>, overrides?: ShortcutOverrides) {
  return visibleShortcutSections({
    sections: sections(overrides),
    search: current,
    shortcutOs: "mac",
  }).flatMap((section) => section.rows.map((row) => row.binding.id));
}

describe("shortcut search", () => {
  it("lists every shortcut before a search", () => {
    expect(
      visibleShortcutSections({
        sections: sections(),
        search: NO_SHORTCUT_SEARCH,
        shortcutOs: "mac",
      }),
    ).toEqual(sections());
  });

  it("lists only the rows the query finds", () => {
    expect(visibleBindings(search("cmd k"))).toEqual([COMMAND_CENTER]);
    expect(visibleBindings(search("nothing is called this"))).toEqual([]);
  });

  it("keeps a row the query found after its keys change or are cleared", () => {
    const found = search("cmd k");

    expect(visibleBindings(found, { [COMMAND_CENTER]: "Shift+Cmd+J" })).toEqual([COMMAND_CENTER]);
    expect(visibleBindings(found, { [COMMAND_CENTER]: UNASSIGNED_COMBO })).toEqual([
      COMMAND_CENTER,
    ]);
  });

  it("keeps an edited row that the query did not find when it was typed", () => {
    const cleared = { [COMMAND_CENTER]: UNASSIGNED_COMBO };
    const typedWhileCleared = search("cmd k", cleared);
    expect(visibleBindings(typedWhileCleared, cleared)).toEqual([]);
    expect(visibleBindings(typedWhileCleared)).toEqual([COMMAND_CENTER]);

    expect(visibleBindings(holdShortcut(typedWhileCleared, COMMAND_CENTER), cleared)).toEqual([
      COMMAND_CENTER,
    ]);
  });

  it("drops a row that no longer matches once the query changes", () => {
    const rebound = { [COMMAND_CENTER]: "Shift+Cmd+J" };

    expect(visibleBindings(search("cmd k", rebound), rebound)).toEqual([]);
  });

  it("adds a row that starts to match, in its usual place", () => {
    expect(visibleBindings(search("cmd k"), { [NEW_WORKSPACE]: "Cmd+K" })).toEqual([
      COMMAND_CENTER,
      NEW_WORKSPACE,
    ]);
  });
});
