import { describe, expect, it, vi } from "vitest";
import { createActionRegistry, createActionScopeStore, type ActionInvocation } from "@/actions";
import type { KeyboardShortcutContext, KeyboardShortcutInput } from "./key-event";
import {
  createShortcutOverrideStore,
  UNASSIGNED_COMBO,
  type ShortcutOverrides,
} from "@/keyboard/shortcut-override-store";
import { createKeybindingRegistry, DuplicateKeybindingError } from "./keybinding-registry";

function keyEvent(overrides: Partial<KeyboardShortcutInput>): KeyboardShortcutInput {
  return {
    key: "",
    code: "",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    ...overrides,
  };
}

const MAC_OTHER: KeyboardShortcutContext = {
  isMac: true,
  usesDesktopBindings: true,
  focusScope: "other",
  commandCenterOpen: false,
};

function createHarness(input: { chordTimeoutMs?: number } = {}) {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  const registry = createKeybindingRegistry({
    actions,
    scopes,
    ...(input.chordTimeoutMs !== undefined ? { chordTimeoutMs: input.chordTimeoutMs } : {}),
  });
  const ran: string[] = [];
  function runnable(id: string): void {
    actions.registerAction({
      id,
      title: id,
      run: () => {
        ran.push(id);
      },
    });
  }
  function press(
    event: Partial<KeyboardShortcutInput>,
    context: Partial<KeyboardShortcutContext> = {},
  ) {
    return registry.dispatchKeyDown(keyEvent(event), { ...MAC_OTHER, ...context });
  }
  return { scopes, actions, registry, ran, runnable, press };
}

const KEY_J = { key: "j", code: "KeyJ" };
const CMD_K = { key: "k", code: "KeyK", metaKey: true };

describe("KeybindingRegistry", () => {
  it("registers and removes bindings at runtime with notifications", () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("inbox.item.next");
    let notifications = 0;
    registry.subscribe(() => {
      notifications += 1;
    });

    const unregister = registry.registerBinding({
      id: "inbox-next",
      actionId: "inbox.item.next",
      combo: "Cmd+J",
    });
    expect(notifications).toBe(1);
    expect(press({ ...KEY_J, metaKey: true }).handled).toBe(true);
    expect(ran).toEqual(["inbox.item.next"]);

    unregister();
    unregister();
    expect(notifications).toBe(2);
    expect(registry.getBinding("inbox-next")).toBeNull();
    expect(press({ ...KEY_J, metaKey: true }).handled).toBe(false);
    registry.dispose();
  });

  it("keeps legacy binding ids so ShortcutOverrideStore overrides apply", async () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("paseo.command-center.toggle");
    registry.registerBinding({
      id: "command-center-toggle-cmd-k-mac",
      actionId: "paseo.command-center.toggle",
      combo: "Cmd+K",
      when: { mac: true },
    });

    let cache: ShortcutOverrides = {};
    const overrideStore = createShortcutOverrideStore({
      cache: {
        read: () => cache,
        write: (next) => {
          cache = next;
          registry.setOverrides(next);
        },
      },
      storage: { write: async () => {}, remove: async () => {} },
      onError: () => {},
    });

    await overrideStore.set("command-center-toggle-cmd-k-mac", "Cmd+J");
    expect(press(CMD_K).handled).toBe(false);
    expect(press({ ...KEY_J, metaKey: true }).handled).toBe(true);

    await overrideStore.clear("command-center-toggle-cmd-k-mac");
    expect(registry.getBinding("command-center-toggle-cmd-k-mac")?.combo).toBe("");
    expect(press({ ...KEY_J, metaKey: true }).handled).toBe(false);

    await overrideStore.remove("command-center-toggle-cmd-k-mac");
    expect(press(CMD_K).handled).toBe(true);
    expect(ran).toEqual(["paseo.command-center.toggle", "paseo.command-center.toggle"]);

    registry.setOverrides({ "command-center-toggle-cmd-k-mac": UNASSIGNED_COMBO });
    expect(registry.getBinding("command-center-toggle-cmd-k-mac")?.parsedChord).toEqual([]);
    registry.dispose();
  });
});

describe("KeybindingRegistry precedence", () => {
  it("fires the binding of the innermost active scope, in either registration order", () => {
    for (const order of [
      ["list", "popover"],
      ["popover", "list"],
    ]) {
      const { registry, scopes, runnable, press, ran } = createHarness();
      runnable("inbox.list.next");
      runnable("inbox.popover.next");
      for (const name of order) {
        registry.registerBinding({
          id: `${name}-next`,
          actionId: `inbox.${name}.next`,
          combo: "J",
          when: { scope: `inbox.${name}` },
        });
      }
      const list = scopes.activate("inbox.list");
      const popover = scopes.activate("inbox.popover");

      expect(press(KEY_J).binding?.id).toBe("popover-next");
      popover.release();
      expect(press(KEY_J).binding?.id).toBe("list-next");
      list.release();
      expect(press(KEY_J).handled).toBe(false);
      expect(ran).toEqual(["inbox.popover.next", "inbox.list.next"]);
      registry.dispose();
    }
  });

  it("lets sibling surfaces share a key through their own scopes", () => {
    const { registry, scopes, runnable, press } = createHarness();
    runnable("inbox.list.next");
    runnable("inbox.preview.next");
    registry.registerBindings([
      { id: "list-next", actionId: "inbox.list.next", combo: "J", when: { scope: "inbox.list" } },
      {
        id: "preview-next",
        actionId: "inbox.preview.next",
        combo: "J",
        when: { scope: "inbox.preview" },
      },
    ]);
    const preview = scopes.activate("inbox.preview");
    expect(press(KEY_J).binding?.id).toBe("preview-next");
    preview.release();
    const list = scopes.activate("inbox.list");
    expect(press(KEY_J).binding?.id).toBe("list-next");
    list.release();
    registry.dispose();
  });

  it("prefers the earliest registered binding at equal rank and falls through when it declines", () => {
    const { registry, actions, scopes, runnable, press } = createHarness();
    runnable("paseo.fallback");
    let declines = true;
    registry.registerBindings([
      { id: "core-e", actionId: "paseo.fallback", combo: "Cmd+E" },
      { id: "plugin-e", actionId: "paseo.plugin.e", combo: "Cmd+E" },
      {
        id: "list-e",
        actionId: "inbox.list.archive",
        combo: "Cmd+E",
        when: { scope: "inbox.list" },
      },
    ]);
    runnable("paseo.plugin.e");
    const cmdE = { key: "e", code: "KeyE", metaKey: true };

    expect(press(cmdE).binding?.id).toBe("core-e");
    const list = scopes.activate("inbox.list");
    actions.registerHandler(
      "inbox.list.archive",
      () => (declines ? { handled: false } : undefined),
      { scope: list },
    );
    expect(press(cmdE).binding?.id).toBe("core-e");
    declines = false;
    expect(press(cmdE).binding?.id).toBe("list-e");
    list.release();
    registry.dispose();
  });

  it("evaluates bindings against the state passed with the key event", () => {
    const { registry, runnable, press } = createHarness();
    runnable("paseo.pane.focus.left");
    registry.registerBinding({
      id: "pane-focus-left",
      actionId: "paseo.pane.focus.left",
      combo: "Cmd+Shift+ArrowLeft",
      when: { mac: true, editable: false },
    });
    const event = { key: "ArrowLeft", code: "ArrowLeft", metaKey: true, shiftKey: true };
    expect(press(event, { focusScope: "message-input" }).handled).toBe(false);
    expect(press(event, { isMac: false }).handled).toBe(false);
    expect(press(event).handled).toBe(true);
    registry.dispose();
  });
});

describe("KeybindingRegistry printable keys", () => {
  it("guards unmodified and Shift-only printable keys from typing surfaces on defaults and rebinds (D522)", () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("inbox.archive");
    runnable("inbox.help");
    runnable("inbox.tab.next");
    registry.registerBindings([
      { id: "printable", actionId: "inbox.archive", combo: "J" },
      { id: "shift-printable", actionId: "inbox.help", combo: "Shift+?" },
      {
        id: "rebound",
        actionId: "inbox.tab.next",
        combo: "Cmd+Shift+ArrowRight",
        when: { mac: true, editable: false },
      },
    ]);
    const shiftQuestion = { key: "?", code: "Slash", shiftKey: true };

    for (const focusScope of ["editable", "message-input", "terminal"] as const) {
      expect(press(KEY_J, { focusScope }).handled).toBe(false);
      expect(press(shiftQuestion, { focusScope }).handled).toBe(false);
    }
    expect(press(KEY_J, { focusScope: "command-center", commandCenterOpen: true }).handled).toBe(
      false,
    );

    registry.setOverrides({ rebound: "Shift+K" });
    expect(
      press({ key: "K", code: "KeyK", shiftKey: true }, { focusScope: "editable" }).handled,
    ).toBe(false);
    registry.setOverrides({ rebound: "Alt+K" });
    expect(
      press({ key: "˚", code: "KeyK", altKey: true }, { focusScope: "editable" }).handled,
    ).toBe(true);

    expect(press(KEY_J).handled).toBe(true);
    expect(press(shiftQuestion).handled).toBe(true);
    expect(ran).toEqual(["inbox.tab.next", "inbox.archive", "inbox.help"]);

    registry.setOverrides({ printable: "Mod+1" });
    expect(registry.getBinding("printable")?.when).toBeUndefined();
    registry.dispose();
  });
});

describe("KeybindingRegistry index", () => {
  it("passes the pressed digit only for Digit bindings", () => {
    const { registry, actions, press } = createHarness();
    const invocations: ActionInvocation[] = [];
    actions.registerHandler("inbox.folder.open", (invocation) => {
      invocations.push(invocation);
    });
    registry.registerBindings([
      { id: "open-first", actionId: "inbox.folder.open", combo: "Cmd+A" },
      { id: "open-index", actionId: "inbox.folder.open", combo: "Cmd+Digit" },
    ]);

    press({ key: "a", code: "KeyA", metaKey: true });
    press({ key: "3", code: "Digit3", metaKey: true });

    expect(invocations.map(({ index }) => index)).toEqual([undefined, 3]);
    registry.dispose();
  });
});

describe("KeybindingRegistry registration identity", () => {
  it("merges two owners of one binding id, and removing either leaves the other", () => {
    for (const [removed, remaining] of [
      ["host-1", "host-2"],
      ["host-2", "host-1"],
    ] as const) {
      const { registry, runnable, press } = createHarness();
      runnable("inbox.refresh");
      const binding = { id: "inbox-refresh", actionId: "inbox.refresh", combo: "Cmd+R" };
      const unregister = {
        "host-1": registry.registerBinding({ ...binding, owner: "host-1" }),
        "host-2": registry.registerBinding({ ...binding, owner: "host-2" }),
      };
      expect(registry.getBindings()).toHaveLength(1);

      unregister[removed]();
      expect(registry.getBinding("inbox-refresh")?.owner).toBe(remaining);
      expect(press({ key: "r", code: "KeyR", metaKey: true }).handled).toBe(true);
      registry.dispose();
    }
  });

  it("rejects a duplicate binding id from the same owner without touching the first", () => {
    const { registry } = createHarness();
    registry.registerBinding({ id: "dup", actionId: "inbox.a", combo: "Cmd+1", owner: "h" });
    expect(() =>
      registry.registerBinding({ id: "dup", actionId: "inbox.b", combo: "Cmd+2", owner: "h" }),
    ).toThrow(DuplicateKeybindingError);
    expect(() =>
      registry.registerBindings([
        { id: "x", actionId: "inbox.x", combo: "Cmd+3" },
        { id: "x", actionId: "inbox.x", combo: "Cmd+4" },
      ]),
    ).toThrow(DuplicateKeybindingError);
    expect(registry.getBinding("dup")?.actionId).toBe("inbox.a");
    expect(registry.getBinding("x")).toBeNull();
    registry.dispose();
  });

  it("commits registerBindings atomically and notifies once per batch", () => {
    const { registry } = createHarness();
    let notifications = 0;
    registry.subscribe(() => {
      notifications += 1;
    });
    expect(() =>
      registry.registerBindings([
        { id: "valid-first", actionId: "paseo.a1", combo: "Cmd+1" },
        { id: "invalid-second", actionId: "paseo.a2", combo: "Cmd+NotARealKey" },
      ]),
    ).toThrow();
    expect(registry.getBindings()).toEqual([]);
    expect(notifications).toBe(0);

    const unregister = registry.registerBindings([
      { id: "b1", actionId: "paseo.a1", combo: "Cmd+1" },
      { id: "b2", actionId: "paseo.a2", combo: "Cmd+2" },
    ]);
    expect(notifications).toBe(1);
    unregister();
    unregister();
    expect(notifications).toBe(2);
    expect(registry.getBindings()).toEqual([]);
    registry.dispose();
  });
});

describe("KeybindingRegistry chords", () => {
  it("handles multi-step chords, ignores bare modifiers, and resets on timeout", () => {
    vi.useFakeTimers();
    try {
      const { registry, runnable, press, ran } = createHarness({ chordTimeoutMs: 1000 });
      runnable("paseo.chord.test");
      registry.registerBinding({
        id: "chord",
        actionId: "paseo.chord.test",
        combo: "Cmd+K Shift+J",
      });

      const step1 = press(CMD_K);
      expect(step1).toMatchObject({ chordPending: true, preventDefault: true });
      expect(registry.getChordState()).toEqual({ step: 1, candidateIds: ["chord"] });
      expect(press({ key: "Shift", code: "ShiftLeft", shiftKey: true }).chordPending).toBe(true);
      expect(press({ key: "J", code: "KeyJ", shiftKey: true }).handled).toBe(true);
      expect(ran).toEqual(["paseo.chord.test"]);
      expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });

      press(CMD_K);
      vi.advanceTimersByTime(1000);
      expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("only reserves a chord prefix while its action can run", () => {
    const { registry, actions, runnable, press, ran } = createHarness();
    runnable("paseo.command-center.toggle");
    registry.registerBindings([
      { id: "chord-cmd-k-j", actionId: "inbox.chord.panel", combo: "Cmd+K J" },
      { id: "single-cmd-k", actionId: "paseo.command-center.toggle", combo: "Cmd+K" },
    ]);

    expect(press(CMD_K)).toMatchObject({ handled: true, chordPending: false });

    let enabled = false;
    const chordRuns: string[] = [];
    actions.registerHandler(
      "inbox.chord.panel",
      () => {
        chordRuns.push("chord");
      },
      { enabled: () => enabled },
    );
    expect(press(CMD_K)).toMatchObject({ handled: true, chordPending: false });
    expect(ran).toEqual(["paseo.command-center.toggle", "paseo.command-center.toggle"]);

    enabled = true;
    expect(press(CMD_K).chordPending).toBe(true);
    expect(press(KEY_J).handled).toBe(true);
    expect(chordRuns).toEqual(["chord"]);
    registry.dispose();
  });

  it("keeps a core key from a later default chord, and gives it to a chord the user set", () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("paseo.command-center.toggle");
    runnable("inbox.chord.panel");
    registry.registerBinding({
      id: "single-cmd-k",
      actionId: "paseo.command-center.toggle",
      combo: "Cmd+K",
    });
    registry.registerBinding({
      id: "chord-cmd-k-j",
      actionId: "inbox.chord.panel",
      combo: "Cmd+K J",
      owner: "plugin",
    });

    expect(press(CMD_K)).toMatchObject({ handled: true, chordPending: false });
    expect(ran).toEqual(["paseo.command-center.toggle"]);

    registry.setOverrides({ "chord-cmd-k-j": "Cmd+K L" });
    expect(press(CMD_K).chordPending).toBe(true);
    expect(press({ key: "l", code: "KeyL" }).handled).toBe(true);
    expect(ran).toEqual(["paseo.command-center.toggle", "inbox.chord.panel"]);
    registry.dispose();
  });

  it("continues a chord the user set past a shorter default chord on the same keys", () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("paseo.theme.cycle");
    runnable("inbox.chord.panel");
    registry.registerBinding({ id: "theme-cycle", actionId: "paseo.theme.cycle", combo: "Cmd+Y" });
    registry.registerBinding({
      id: "chord-cmd-g-j",
      actionId: "inbox.chord.panel",
      combo: "Cmd+G J",
      owner: "plugin",
    });
    registry.setOverrides({ "theme-cycle": "Cmd+G J K" });

    expect(press({ key: "g", code: "KeyG", metaKey: true }).chordPending).toBe(true);
    expect(press(KEY_J).chordPending).toBe(true);
    expect(press({ key: "k", code: "KeyK" }).handled).toBe(true);
    expect(ran).toEqual(["paseo.theme.cycle"]);

    registry.setOverrides({});
    press({ key: "g", code: "KeyG", metaKey: true });
    expect(press(KEY_J).handled).toBe(true);
    expect(ran).toEqual(["paseo.theme.cycle", "inbox.chord.panel"]);
    registry.dispose();
  });

  it("drops a pending chord when its binding is rebound or replaced", () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("inbox.chord.run");
    const unregister = registry.registerBinding({
      id: "chord-main",
      actionId: "inbox.chord.run",
      combo: "Cmd+K J",
    });

    press(CMD_K);
    registry.setOverrides({ "chord-main": "Cmd+X L" });
    expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });

    registry.setOverrides({});
    press(CMD_K);
    expect(registry.getChordState().step).toBe(1);
    unregister();
    registry.registerBinding({ id: "chord-main", actionId: "inbox.chord.run", combo: "Cmd+K L" });
    expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });
    expect(press({ key: "l", code: "KeyL" }).handled).toBe(false);
    expect(ran).toEqual([]);
    registry.dispose();
  });
});

describe("KeybindingRegistry display keys", () => {
  it("resolves the keys to show for an action on a platform", () => {
    const { registry } = createHarness();
    registry.registerBindings([
      {
        id: "toggle-mac",
        actionId: "paseo.sidebar.toggle",
        combo: "Cmd+B",
        when: { mac: true },
      },
      {
        id: "toggle-other",
        actionId: "paseo.sidebar.toggle",
        combo: "Ctrl+B",
        when: { mac: false },
      },
      { id: "toggle-alt", actionId: "paseo.sidebar.toggle", combo: "Ctrl+Alt+B" },
    ]);
    const mac = { isMac: true, usesDesktopBindings: true };
    const other = { isMac: false, usesDesktopBindings: true };

    expect(registry.getDisplayKeys("paseo.sidebar.toggle", mac)).toEqual([["meta", "B"]]);
    expect(registry.getDisplayKeys("paseo.sidebar.toggle", other)).toEqual([["ctrl", "B"]]);

    registry.setOverrides({ "toggle-mac": "Cmd+Shift+B" });
    expect(registry.getDisplayKeys("paseo.sidebar.toggle", mac)).toEqual([["meta", "shift", "B"]]);

    registry.setOverrides({ "toggle-mac": UNASSIGNED_COMBO });
    expect(registry.getDisplayKeys("paseo.sidebar.toggle", mac)).toEqual([["ctrl", "alt", "B"]]);
    expect(registry.getDisplayKeys("paseo.missing", mac)).toBeNull();
    registry.dispose();
  });
});

describe("KeybindingRegistry conflicts", () => {
  it("reports overlapping bindings and keeps distinct named scopes apart", () => {
    const { registry } = createHarness();
    registry.registerBindings([
      {
        id: "list1-archive",
        actionId: "inbox.list1.archive",
        combo: "Cmd+E",
        when: { scope: "inbox.list1" },
      },
      {
        id: "list2-archive",
        actionId: "inbox.list2.archive",
        combo: "Cmd+E",
        when: { scope: "inbox.list2" },
      },
      {
        id: "list1-duplicate",
        actionId: "inbox.list1.edit",
        combo: "Cmd+E",
        when: { scope: "inbox.list1" },
      },
      {
        id: "global-explorer",
        actionId: "paseo.explorer.toggle",
        combo: "Cmd+E",
        when: { mac: true },
      },
      {
        id: "non-mac-binding",
        actionId: "paseo.explorer.win",
        combo: "Cmd+E",
        when: { mac: false },
      },
      { id: "mod-b", actionId: "paseo.sidebar.left", combo: "Mod+B" },
    ]);

    expect(
      registry
        .findConflictsForBinding("list2-archive")
        .map((c) => c.conflictingBinding.id)
        .sort(),
    ).toEqual(["global-explorer", "non-mac-binding"]);
    expect(
      registry
        .findConflictsForBinding("list1-archive", { mac: true })
        .map((c) => c.conflictingBinding.id)
        .sort(),
    ).toEqual(["global-explorer", "list1-duplicate"]);
    expect(registry.findConflictsForBinding("non-mac-binding", { mac: true })).toEqual([]);
    expect(
      registry
        .findConflictsForBinding({ combo: "Cmd+B", when: { mac: true } }, { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["mod-b"]);
    expect(
      registry.findConflictsForBinding({ combo: "Cmd+B", when: { mac: false } }, { mac: false }),
    ).toEqual([]);
    expect(registry.getConflicts({ mac: true })).toHaveLength(4);
    registry.dispose();
  });

  it("distinguishes shortcuts that share a physical code but not a key", () => {
    const { registry } = createHarness();
    registry.registerBindings([
      { id: "cmd-slash", actionId: "paseo.slash", combo: "Cmd+/", when: { mac: true } },
      { id: "cmd-question", actionId: "paseo.question", combo: "Cmd+?", when: { mac: true } },
      {
        id: "cmd-shift-slash",
        actionId: "paseo.shift.slash",
        combo: "Cmd+Shift+/",
        when: { mac: true },
      },
      {
        id: "cmd-shift-question",
        actionId: "paseo.shift.question",
        combo: "Cmd+Shift+?",
        when: { mac: true },
      },
      { id: "cmd-alt-slash", actionId: "paseo.alt.slash", combo: "Cmd+Alt+/", when: { mac: true } },
      {
        id: "cmd-alt-question",
        actionId: "paseo.alt.question",
        combo: "Cmd+Alt+?",
        when: { mac: true },
      },
    ]);
    expect(registry.findConflictsForBinding("cmd-slash", { mac: true })).toEqual([]);
    expect(
      registry
        .findConflictsForBinding("cmd-shift-slash", { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["cmd-shift-question"]);
    expect(
      registry
        .findConflictsForBinding("cmd-alt-slash", { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["cmd-alt-question"]);
    expect(registry.getConflicts({ mac: true })).toHaveLength(2);
    registry.dispose();
  });

  it("previews a rebind with the same guards setOverrides would apply", () => {
    const { registry } = createHarness();
    registry.registerBindings([
      {
        id: "pane-focus-left",
        actionId: "paseo.pane.focus.left",
        combo: "Cmd+Shift+ArrowLeft",
        when: { mac: true, editable: false },
      },
      {
        id: "editable-digit",
        actionId: "inbox.snippet",
        combo: "Cmd+1",
        when: { mac: true, editable: true },
      },
      {
        id: "other-j",
        actionId: "inbox.other.j",
        combo: "J",
        when: { mac: true, focusScope: "other" },
      },
    ]);

    expect(
      registry
        .findConflictsForBinding({ id: "pane-focus-left", combo: "Mod+1" }, { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["editable-digit"]);

    const printable = registry.findConflictsForBinding(
      { id: "pane-focus-left", combo: "J" },
      { mac: true },
    );
    expect(printable.map((c) => c.conflictingBinding.id)).toEqual(["other-j"]);
    expect(printable[0]?.binding.when).toEqual({
      mac: true,
      editable: false,
      terminal: false,
      commandCenter: false,
    });
    registry.dispose();
  });
});

describe("KeybindingRegistry capture feedback", () => {
  const modeCycle = {
    id: "mode-cycle-shift-tab",
    actionId: "paseo.message-input.mode-cycle",
    combo: "Shift+Tab",
    when: { commandCenter: false, focusScope: "message-input" },
  } as const;

  it("says a printable combo for a typing-only binding can never fire", () => {
    const { registry } = createHarness();
    registry.registerBinding(modeCycle);

    expect(registry.checkCapture("mode-cycle-shift-tab", "Shift+M", { mac: true }).canFire).toBe(
      false,
    );
    expect(registry.checkCapture("mode-cycle-shift-tab", "Shift+Tab", { mac: true }).canFire).toBe(
      true,
    );
    expect(registry.checkCapture("mode-cycle-shift-tab", "Mod+M", { mac: true }).canFire).toBe(
      true,
    );
    registry.dispose();
  });

  it("lets a printable combo through when the binding also applies outside typing", () => {
    const { registry } = createHarness();
    registry.registerBinding({
      id: "model-toggle",
      actionId: "paseo.message-input.model-toggle",
      combo: "Mod+/",
      when: { focusScope: ["message-input", "editable", "other"] },
    });

    expect(registry.checkCapture("model-toggle", "M", { mac: true }).canFire).toBe(true);
    registry.dispose();
  });

  it("names the bindings a captured combo shares a context with", () => {
    const { registry } = createHarness();
    registry.registerBindings([
      { id: "sidebar", actionId: "paseo.sidebar.toggle", combo: "Mod+B" },
      { id: "theme", actionId: "paseo.theme.cycle", combo: "Mod+Shift+T" },
    ]);

    const check = registry.checkCapture("theme", "Mod+B", { mac: true });
    expect(check.canFire).toBe(true);
    expect(check.conflicts.map((c) => c.conflictingBinding.actionId)).toEqual([
      "paseo.sidebar.toggle",
    ]);
    registry.dispose();
  });

  it("fires a user-set binding ahead of a default registered earlier on the same key", () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("paseo.sidebar.toggle");
    runnable("paseo.theme.cycle");
    registry.registerBindings([
      { id: "sidebar", actionId: "paseo.sidebar.toggle", combo: "Cmd+B" },
      { id: "theme", actionId: "paseo.theme.cycle", combo: "Cmd+Shift+T" },
    ]);
    const cmdB = { key: "b", code: "KeyB", metaKey: true };

    expect(press(cmdB).binding?.id).toBe("sidebar");
    registry.setOverrides({ theme: "Cmd+B" });
    expect(press(cmdB).binding?.id).toBe("theme");
    registry.setOverrides({});
    expect(press(cmdB).binding?.id).toBe("sidebar");
    expect(ran).toEqual(["paseo.sidebar.toggle", "paseo.theme.cycle", "paseo.sidebar.toggle"]);
    registry.dispose();
  });
});

describe("KeybindingRegistry silent aliases", () => {
  it("stays out of display keys and conflict queries while still dispatching", () => {
    const { registry, runnable, press, ran } = createHarness();
    runnable("paseo.workspace.terminal.new");
    runnable("paseo.other");
    registry.registerBindings([
      {
        id: "terminal-alias",
        actionId: "paseo.workspace.terminal.new",
        combo: "Ctrl+`",
        when: { mac: true },
        silent: true,
      },
      {
        id: "terminal-primary",
        actionId: "paseo.workspace.terminal.new",
        combo: "Cmd+J",
        when: { mac: true },
      },
      {
        id: "other-binding",
        actionId: "paseo.other",
        combo: "Ctrl+`",
        when: { mac: true },
      },
    ]);

    expect(
      registry.getDisplayKeys("paseo.workspace.terminal.new", {
        isMac: true,
        usesDesktopBindings: true,
      }),
    ).toEqual([["meta", "J"]]);
    expect(registry.getConflicts({ mac: true })).toEqual([]);
    expect(registry.findConflictsForBinding("terminal-alias", { mac: true })).toEqual([]);
    expect(registry.checkCapture("other-binding", "Ctrl+`", { mac: true })).toEqual({
      canFire: true,
      conflicts: [],
    });

    // Non-silent binding wins at equal scope rank even when registered after the silent alias.
    const ctrlBackquote = { key: "`", code: "Backquote", ctrlKey: true };
    expect(press(ctrlBackquote).binding?.id).toBe("other-binding");
    expect(ran).toEqual(["paseo.other"]);
    registry.dispose();
  });

  it("suppresses silent aliases only when an overlapping non-silent binding for the same action is overridden", () => {
    const { registry, runnable, press } = createHarness();
    runnable("paseo.workspace.terminal.new");
    registry.registerBindings([
      {
        id: "terminal-mac",
        actionId: "paseo.workspace.terminal.new",
        combo: "Cmd+J",
        when: { mac: true },
      },
      {
        id: "terminal-non-mac",
        actionId: "paseo.workspace.terminal.new",
        combo: "Ctrl+J",
        when: { mac: false },
      },
      {
        id: "terminal-alias-mac",
        actionId: "paseo.workspace.terminal.new",
        combo: "Ctrl+`",
        when: { mac: true },
        silent: true,
      },
      {
        id: "terminal-alias-non-mac",
        actionId: "paseo.workspace.terminal.new",
        combo: "Ctrl+`",
        when: { mac: false },
        silent: true,
      },
    ]);
    const ctrlBackquote = { key: "`", code: "Backquote", ctrlKey: true };

    expect(press(ctrlBackquote, { isMac: true }).binding?.id).toBe("terminal-alias-mac");
    expect(press(ctrlBackquote, { isMac: false }).binding?.id).toBe("terminal-alias-non-mac");

    registry.setOverrides({ "terminal-mac": "Cmd+Alt+T" });
    expect(press(ctrlBackquote, { isMac: true }).handled).toBe(false);
    expect(registry.getBinding("terminal-alias-mac")?.parsedChord).toEqual([]);
    expect(press(ctrlBackquote, { isMac: false }).binding?.id).toBe("terminal-alias-non-mac");

    registry.setOverrides({ "terminal-mac": UNASSIGNED_COMBO });
    expect(press(ctrlBackquote, { isMac: true }).handled).toBe(false);

    registry.setOverrides({});
    expect(press(ctrlBackquote, { isMac: true }).binding?.id).toBe("terminal-alias-mac");
    registry.dispose();
  });

  it("uses defaultWhen only for the shipped default combo while keeping terminal guards on unrelated overrides", () => {
    const { registry, runnable, press } = createHarness();
    runnable("paseo.workspace.terminal.new");
    runnable("paseo.project.open");
    registry.registerBindings([
      {
        id: "terminal-non-mac",
        actionId: "paseo.workspace.terminal.new",
        combo: "Ctrl+J",
        when: { mac: false, commandCenter: false },
        defaultWhen: { mac: false, commandCenter: false, terminal: false },
      },
      {
        id: "project-open-non-mac",
        actionId: "paseo.project.open",
        combo: "Ctrl+O",
        when: { mac: false, terminal: false },
      },
    ]);

    const nonMacTerminal = { isMac: false, focusScope: "terminal" as const };
    expect(press({ key: "j", code: "KeyJ", ctrlKey: true }, nonMacTerminal).handled).toBe(false);

    registry.setOverrides({
      "terminal-non-mac": "Ctrl+Alt+Y",
      "project-open-non-mac": "Ctrl+R",
    });
    expect(
      press({ key: "y", code: "KeyY", ctrlKey: true, altKey: true }, nonMacTerminal).binding?.id,
    ).toBe("terminal-non-mac");
    // Unrelated saved override keeps its terminal exclusion so shells retain Ctrl+R.
    expect(press({ key: "r", code: "KeyR", ctrlKey: true }, nonMacTerminal).handled).toBe(false);

    registry.setOverrides({ "terminal-non-mac": "Y" });
    expect(press({ key: "y", code: "KeyY" }, nonMacTerminal).handled).toBe(false);
    registry.dispose();
  });

  it("matches findConflictsForBinding previews with registered getConflicts for a defaultWhen binding", () => {
    const { registry, runnable } = createHarness();
    runnable("paseo.terminal.only");
    runnable("paseo.workspace.terminal.new");
    registry.registerBinding({
      id: "terminal-only-ctrl-j",
      actionId: "paseo.terminal.only",
      combo: "Ctrl+J",
      when: { mac: false, focusScope: "terminal" },
    });

    const candidate = {
      id: "terminal-non-mac",
      actionId: "paseo.workspace.terminal.new",
      combo: "Ctrl+J",
      when: { mac: false, commandCenter: false },
      defaultWhen: { mac: false, commandCenter: false, terminal: false },
    };
    expect(registry.findConflictsForBinding(candidate, { mac: false })).toEqual([]);
    registry.registerBinding(candidate);
    expect(registry.getConflicts({ mac: false })).toEqual([]);
    registry.dispose();
  });
});
