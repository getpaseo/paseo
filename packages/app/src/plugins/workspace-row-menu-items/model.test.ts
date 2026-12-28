import { describe, expect, it } from "vitest";
import type { InstalledPlugin } from "../types";
import { resolveWorkspaceRowButtons, toggleWorkspaceRowButton } from "./model";

function installed(id: string, serverId: string, itemIds: string[]): InstalledPlugin {
  return {
    id,
    serverId,
    locale: "en",
    i18n: { resolve: (text: string) => text },
    workspaceRowMenuItems: itemIds.map((itemId) => ({
      id: itemId,
      title: `${id} ${itemId}`,
      button: itemId === "menu-only" ? undefined : { icon: "Flag" },
      Component: () => null,
    })),
  } as unknown as InstalledPlugin;
}

const PLUGINS = [
  installed("marks", "host-a", ["menu-only", "add"]),
  installed("notes", "host-a", ["open"]),
  installed("sync", "host-a", ["run"]),
  installed("marks", "host-b", ["add"]),
];

function shown(choices: Record<string, boolean>, plugins = PLUGINS): string[] {
  return resolveWorkspaceRowButtons(plugins, choices)
    .filter((button) => button.shown)
    .map((button) => button.key);
}

describe("resolveWorkspaceRowButtons", () => {
  it("offers each item that has a button once across hosts", () => {
    expect(resolveWorkspaceRowButtons(PLUGINS, {}).map(({ key, title }) => [key, title])).toEqual([
      ["marks/add", "marks add"],
      ["notes/open", "notes open"],
      ["sync/run", "sync run"],
    ]);
  });

  it("shows untouched buttons up to the limit", () => {
    expect(shown({})).toEqual(["marks/add", "notes/open"]);
  });

  it("gives a place to a chosen button before an untouched one", () => {
    expect(shown({ "sync/run": true })).toEqual(["marks/add", "sync/run"]);
    expect(shown({ "notes/open": true, "sync/run": true })).toEqual(["notes/open", "sync/run"]);
  });

  it("never shows a hidden button, even with room", () => {
    expect(shown({ "marks/add": false, "notes/open": false })).toEqual(["sync/run"]);
    expect(shown({ "marks/add": false, "notes/open": false, "sync/run": false })).toEqual([]);
  });
});

describe("toggleWorkspaceRowButton", () => {
  it("hides a button without bringing up the one that was waiting", () => {
    const choices = toggleWorkspaceRowButton(resolveWorkspaceRowButtons(PLUGINS, {}), "marks/add");
    expect(shown(choices)).toEqual(["notes/open"]);
  });

  it("swaps one button for another and keeps the choice when a plugin is installed", () => {
    const hidden = toggleWorkspaceRowButton(resolveWorkspaceRowButtons(PLUGINS, {}), "marks/add");
    const swapped = toggleWorkspaceRowButton(
      resolveWorkspaceRowButtons(PLUGINS, hidden),
      "sync/run",
    );
    expect(shown(swapped)).toEqual(["notes/open", "sync/run"]);
    expect(shown(swapped, [installed("a-new-plugin", "host-a", ["go"]), ...PLUGINS])).toEqual([
      "notes/open",
      "sync/run",
    ]);
  });
});
