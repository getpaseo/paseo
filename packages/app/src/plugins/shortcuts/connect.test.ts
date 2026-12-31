import { describe, expect, it } from "vitest";
import { createActionRegistry, createActionScopeStore } from "@/actions";
import { createKeybindingRegistry } from "@/keyboard";
import { ShortcutOverridesSchema } from "@/keyboard/shortcut-override-store";
import type { PluginActionEntry, PluginKeybindingEntry } from "../types";
import { connectPluginShortcuts, type PluginShortcutInstallation } from "./connect";

function installation(
  serverId: string,
  overrides: Partial<PluginShortcutInstallation> = {},
): PluginShortcutInstallation {
  return {
    id: "inbox",
    serverId,
    locale: "en",
    i18n: { resolve: (text) => (typeof text === "string" ? text : "translated") },
    actions: [{ id: "open", title: "Open Inbox", context: "global", run: () => {} }],
    keybindings: [{ id: "open", action: "open", combo: "Mod+Shift+I" }],
    ...overrides,
  };
}

function setup(initial: PluginShortcutInstallation[]) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  const keybindings = createKeybindingRegistry({ actions, scopes });
  const ran: string[] = [];
  const disconnect = connectPluginShortcuts({
    plugins: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => snapshot,
    },
    actions,
    keybindings,
    run(plugin, action) {
      ran.push(`${plugin.serverId}:${action.id}`);
    },
  });
  function publish(next: PluginShortcutInstallation[]) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  return { actions, keybindings, ran, publish, disconnect };
}

describe("connectPluginShortcuts", () => {
  it("registers a plugin's actions and keybindings under its namespace, owned by its host", () => {
    const { actions, keybindings, ran } = setup([installation("laptop")]);

    expect(actions.getAction("inbox.open")).toMatchObject({
      title: "Open Inbox",
      context: "global",
      owners: ["laptop"],
    });
    expect(keybindings.getBinding("inbox.open")).toMatchObject({
      actionId: "inbox.open",
      combo: "Mod+Shift+I",
      owner: "laptop",
    });
    actions.dispatch("inbox.open");
    expect(ran).toEqual(["laptop:open"]);
  });

  it("applies saved overrides to a shortcut declared on a Command Center item", () => {
    const { keybindings } = setup([
      installation("laptop", {
        keybindings: [
          { id: "open", action: "open", combo: "Mod+Shift+I", legacyCommandId: "review" },
        ],
      }),
    ]);
    keybindings.setOverrides({ "plugin:inbox:review": "Alt+R" });
    expect(keybindings.getBinding("plugin:inbox:review")).toMatchObject({
      actionId: "inbox.open",
      defaultCombo: "Mod+Shift+I",
      combo: "Alt+R",
    });
  });

  it("applies a rebind saved before ids were dot-only", () => {
    const { keybindings } = setup([installation("laptop")]);

    keybindings.setOverrides(ShortcutOverridesSchema.parse({ "plugin-inbox/open": "Mod+Shift+U" }));

    expect(keybindings.getBinding("inbox.open")).toMatchObject({
      combo: "Mod+Shift+U",
      isOverridden: true,
    });
  });

  it("names a keybinding's scope in the plugin's namespace", () => {
    const list: PluginActionEntry = { id: "list.next", title: "Next", context: "global" };
    const next: PluginKeybindingEntry = {
      id: "list.next",
      action: "list.next",
      combo: "J",
      scope: "list",
    };
    const { keybindings } = setup([
      installation("laptop", { actions: [list], keybindings: [next] }),
    ]);

    expect(keybindings.getBinding("inbox.list.next")?.when).toMatchObject({
      scope: "inbox.list",
    });
  });

  it("keeps one action and one keybinding for the same plugin on two hosts, and drops a host's share on removal", () => {
    const laptop = installation("laptop");
    const desktop = installation("desktop");
    const { actions, keybindings, publish } = setup([laptop, desktop]);

    expect(actions.getAction("inbox.open")?.owners).toEqual(["laptop", "desktop"]);
    expect(keybindings.getBindings().filter((binding) => binding.id === "inbox.open")).toHaveLength(
      1,
    );

    publish([desktop]);
    expect(actions.getAction("inbox.open")?.owners).toEqual(["desktop"]);
    expect(keybindings.getBinding("inbox.open")?.owner).toBe("desktop");
  });

  it("follows a contribution's removal and the plugin's locale", () => {
    const plugin = installation("laptop");
    const { actions, keybindings, publish } = setup([plugin]);

    publish([{ ...plugin, locale: "fr", i18n: { resolve: () => "Ouvrir" } }]);
    expect(actions.getAction("inbox.open")?.title).toBe("Ouvrir");

    publish([{ ...plugin, actions: [], keybindings: [] }]);
    expect(actions.getAction("inbox.open")).toBeNull();
    expect(keybindings.getBinding("inbox.open")).toBeNull();
  });

  it("removes everything on disconnect", () => {
    const { actions, keybindings, disconnect } = setup([installation("laptop")]);
    disconnect();
    expect(actions.listActions()).toEqual([]);
    expect(keybindings.getBindings()).toEqual([]);
  });
});
