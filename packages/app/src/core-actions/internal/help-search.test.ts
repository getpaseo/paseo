import { describe, expect, it } from "vitest";
import { UNASSIGNED_COMBO, type ShortcutOverrides } from "@/keyboard/shortcut-override-store";
import { filterShortcutHelpSections, shortcutSearchText } from "./help-search";
import { createCoreRegistries } from "./provider";
import { buildShortcutSections } from "./sections";

const MAC_DESKTOP = { isMac: true, usesDesktopBindings: true };
const NON_MAC_DESKTOP = { isMac: false, usesDesktopBindings: true };
const NEW_WORKSPACE_BINDING = "workspace-new-cmd-n-mac";
const NEW_WORKSPACE = "paseo.workspace.new";

/**
 * The i18n port, filled with the real English strings the rows use. Translation
 * is the only dependency the filter cannot compute, so it is injected rather
 * than mocked.
 */
const EN: Record<string, string> = {
  "settings.shortcuts.sections.workspaces": "Workspaces",
  "settings.shortcuts.help.newWorkspace": "New workspace",
  "settings.shortcuts.help.openProject": "Open project",
};

function translate(key: string): string {
  return EN[key] ?? key;
}

function sections(overrides: ShortcutOverrides = {}, platform = MAC_DESKTOP) {
  const { keybindings } = createCoreRegistries();
  keybindings.setOverrides(overrides);
  return buildShortcutSections({
    bindings: keybindings.getBindings(),
    platform,
    translate,
  });
}

function filter(query: string, overrides: ShortcutOverrides = {}, platform = MAC_DESKTOP) {
  return filterShortcutHelpSections({
    sections: sections(overrides, platform),
    query,
    shortcutOs: platform.isMac ? "mac" : "non-mac",
  });
}

function matchedRowIds(
  query: string,
  overrides: ShortcutOverrides = {},
  platform = MAC_DESKTOP,
): string[] {
  return filter(query, overrides, platform).flatMap((section) => section.rows.map((row) => row.id));
}

describe("shortcutSearchText", () => {
  it("covers the tokens, the rendered badge, and the modifier aliases", () => {
    const text = shortcutSearchText([["mod", "N"]], "mac");

    expect(text).toContain("mod N");
    expect(text).toContain("⌘N");
    expect(text).toContain("cmd+N");
    expect(text).toContain("command+N");
  });

  // The alias expansion is combinatorial, so a flattened chord would multiply
  // the two combos together and invent spellings for keys never pressed at once.
  it("keeps a multi-step chord's combos apart", () => {
    const text = shortcutSearchText(
      [
        ["mod", "K"],
        ["mod", "N"],
      ],
      "mac",
    );

    expect(text).toContain("cmd+K");
    expect(text).toContain("cmd+N");
    expect(text).not.toContain("cmd+K+cmd+N");
  });
});

describe("filterShortcutHelpSections", () => {
  it("returns every section for a blank query", () => {
    expect(filter("  ")).toHaveLength(sections().length);
  });

  it("matches a row by its label", () => {
    expect(matchedRowIds("new workspace")).toContain(NEW_WORKSPACE);
  });

  it("matches a row by the rendered badge", () => {
    expect(matchedRowIds("⌘n")).toContain(NEW_WORKSPACE);
  });

  it("matches a row by a spelled-out modifier", () => {
    expect(matchedRowIds("command+n")).toContain(NEW_WORKSPACE);
  });

  // The reported bug, from the search side: the cheat sheet has to stop finding
  // a row by keys the user has rebound away from.
  it("finds a rebound row by its new keys and not by the superseded default", () => {
    const overrides = { [NEW_WORKSPACE_BINDING]: "Cmd+Shift+K" };

    expect(matchedRowIds("cmd+shift+k", overrides)).toContain(NEW_WORKSPACE);
    expect(matchedRowIds("cmd+n", overrides)).not.toContain(NEW_WORKSPACE);
  });

  // Defaults are written Cmd first, while recording writes Cmd last. The order a
  // combo happens to be stored in must not decide which queries find it.
  describe.each(["Cmd+Shift+K", "Shift+Cmd+K"])("a shortcut stored as %s", (stored) => {
    const overrides = { [NEW_WORKSPACE_BINDING]: stored };

    it.each([
      "cmd shift k",
      "cmd+shift+k",
      "command shift k",
      "shift cmd k",
      "shift+command+k",
      "⇧⌘k",
    ])("is found by %s", (query) => {
      expect(matchedRowIds(query, overrides)).toContain(NEW_WORKSPACE);
    });

    it.each(["cmd k", "cmd+k", "command k"])("is not found by %s", (query) => {
      expect(matchedRowIds(query, overrides)).not.toContain(NEW_WORKSPACE);
    });
  });

  it("finds a recorded shortcut by its modifiers in any order", () => {
    const overrides = { [NEW_WORKSPACE_BINDING]: "Ctrl+Alt+Shift+Cmd+K" };

    expect(matchedRowIds("cmd option shift ctrl k", overrides)).toContain(NEW_WORKSPACE);
    expect(matchedRowIds("shift+ctrl+alt+cmd+k", overrides)).toContain(NEW_WORKSPACE);
  });

  it("finds a shortcut on Windows and Linux by its modifiers in any order", () => {
    expect(filter("ctrl shift p", {}, NON_MAC_DESKTOP)).not.toEqual([]);
    expect(filter("shift+control+p", {}, NON_MAC_DESKTOP)).toEqual(
      filter("ctrl shift p", {}, NON_MAC_DESKTOP),
    );
  });

  it("matches explicit Meta (Cmd) overrides by Win and not Ctrl on Windows and Linux", () => {
    const overrides = { "workspace-tab-navigate-relative-alt-shift-left": "Cmd+[" };

    expect(matchedRowIds("win+[", overrides, NON_MAC_DESKTOP)).toContain(
      "paseo.workspace.tab.previous",
    );
    expect(matchedRowIds("ctrl+[", overrides, NON_MAC_DESKTOP)).not.toContain(
      "paseo.workspace.tab.previous",
    );
  });

  it("still finds an unassigned row by its label", () => {
    const overrides = { [NEW_WORKSPACE_BINDING]: UNASSIGNED_COMBO };

    expect(matchedRowIds("new workspace", overrides)).toContain(NEW_WORKSPACE);
    expect(matchedRowIds("cmd+n", overrides)).not.toContain(NEW_WORKSPACE);
  });

  it("keeps every row of a section whose own title matches", () => {
    const matched = filter("layout").find((section) => section.id === "layout");
    const all = sections().find((section) => section.id === "layout");

    expect(matched?.rows).toHaveLength(all?.rows.length ?? 0);
  });

  it("drops a section whose rows all miss", () => {
    expect(filter("no shortcut spells this")).toEqual([]);
  });
});
