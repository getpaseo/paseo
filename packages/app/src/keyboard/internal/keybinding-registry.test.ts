import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BINDINGS,
  UNASSIGNED_COMBO,
  type KeyboardShortcutInput,
  type ShortcutOverrides,
} from "@/keyboard/keyboard-shortcuts";
import { createShortcutOverrideStore } from "@/keyboard/shortcut-override-store";
import { createActionRegistry } from "./action-registry";
import { createActionScopeStore } from "./action-scope-store";
import { createKeybindingRegistry, fromLegacyShortcutBinding } from "./keybinding-registry";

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

describe("KeybindingRegistry", () => {
  it("registers and removes bindings at runtime with reactive notifications", () => {
    const scopeStore = createActionScopeStore({ mac: true, desktop: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    let runs = 0;
    actionRegistry.registerAction({
      id: "inbox/item.next",
      title: "Next item",
      run: () => {
        runs += 1;
      },
    });

    let notifications = 0;
    registry.subscribe(() => {
      notifications += 1;
    });

    const unregister = registry.registerBinding({
      id: "inbox-next",
      actionId: "inbox/item.next",
      combo: "Cmd+J",
    });
    expect(notifications).toBe(1);
    expect(registry.getBinding("inbox-next")?.combo).toBe("Cmd+J");

    const hit = registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ", metaKey: true }));
    expect(hit.handled).toBe(true);
    expect(runs).toBe(1);

    unregister();
    expect(notifications).toBe(2);
    expect(registry.getBinding("inbox-next")).toBeNull();

    const miss = registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ", metaKey: true }));
    expect(miss.handled).toBe(false);
    expect(runs).toBe(1);
    registry.dispose();
  });

  it("preserves all legacy DEFAULT_BINDINGS ids and merges with ShortcutOverrideStore", async () => {
    const scopeStore = createActionScopeStore({ mac: true, desktop: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    let cache: ShortcutOverrides = {};
    const overrideStore = createShortcutOverrideStore({
      cache: {
        read: () => cache,
        write: (next) => {
          cache = next;
          registry.setOverrides(next);
        },
      },
      storage: {
        write: async () => {},
        remove: async () => {},
      },
      onError: () => {},
    });

    // Register every legacy binding converted via fromLegacyShortcutBinding.
    const unregisterDefaults = registry.registerBindings(
      DEFAULT_BINDINGS.map(fromLegacyShortcutBinding),
    );
    expect(registry.getBindings()).toHaveLength(DEFAULT_BINDINGS.length);
    for (const legacy of DEFAULT_BINDINGS) {
      expect(registry.getBinding(legacy.id)?.id).toBe(legacy.id);
    }

    // Verify registry preserves all legacy binding IDs; clean up legacy set and test
    // override round-trip on a namespaced action id with the legacy binding id.
    unregisterDefaults();

    let opened = 0;
    const legacyCommandCenter = DEFAULT_BINDINGS.find(
      (b) => b.id === "command-center-toggle-cmd-k-mac",
    )!;
    registry.registerBinding({
      ...fromLegacyShortcutBinding(legacyCommandCenter),
      actionId: "paseo/command-center.toggle",
    });
    actionRegistry.registerAction({
      id: "paseo/command-center.toggle",
      title: "Toggle Command Center",
      run: () => {
        opened += 1;
      },
    });

    // Default Cmd+K works.
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true })).handled,
    ).toBe(true);
    expect(opened).toBe(1);

    // Override via ShortcutOverrideStore using the legacy binding id.
    await overrideStore.set("command-center-toggle-cmd-k-mac", "Cmd+J");
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true })).handled,
    ).toBe(false);
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ", metaKey: true })).handled,
    ).toBe(true);
    expect(opened).toBe(2);

    // Clear (unassign) via ShortcutOverrideStore.
    await overrideStore.clear("command-center-toggle-cmd-k-mac");
    expect(registry.getBinding("command-center-toggle-cmd-k-mac")?.combo).toBe("");
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ", metaKey: true })).handled,
    ).toBe(false);

    // Reset restores default Cmd+K.
    await overrideStore.remove("command-center-toggle-cmd-k-mac");
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true })).handled,
    ).toBe(true);
    expect(opened).toBe(3);

    // Verify UNASSIGNED_COMBO matches null semantics.
    registry.setOverrides({ "command-center-toggle-cmd-k-mac": UNASSIGNED_COMBO });
    expect(registry.getBinding("command-center-toggle-cmd-k-mac")?.parsedChord).toEqual([]);
    registry.dispose();
  });

  it("orders matches by when specificity and falls through when handlers decline or are disabled", () => {
    const scopeStore = createActionScopeStore({ mac: true, focusScope: "other" });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });
    const calls: string[] = [];

    let listHandlerEnabled = true;
    let listHandlerDecline = false;

    actionRegistry.registerAction({
      id: "paseo/global.enter",
      title: "Global Enter",
      run: () => {
        calls.push("global");
      },
    });
    actionRegistry.registerAction({
      id: "inbox/list.open",
      title: "Open List Item",
    });
    actionRegistry.registerHandler(
      "inbox/list.open",
      () => {
        if (listHandlerDecline) {
          calls.push("list-declined");
          return { handled: false };
        }
        calls.push("list-handled");
        return true;
      },
      { enabled: () => listHandlerEnabled },
    );

    actionRegistry.registerAction({
      id: "inbox/modal.confirm",
      title: "Confirm Modal",
      run: () => {
        calls.push("modal");
      },
    });

    registry.registerBindings([
      {
        id: "global-enter",
        actionId: "paseo/global.enter",
        combo: "Enter",
        when: { commandCenter: false, terminal: false },
      },
      {
        id: "list-enter",
        actionId: "inbox/list.open",
        combo: "Enter",
        when: { scope: "inbox/list1" },
      },
      {
        id: "modal-enter",
        actionId: "inbox/modal.confirm",
        combo: "Enter",
        when: { overlayOpen: true },
      },
    ]);

    const enter = keyEvent({ key: "Enter", code: "Enter" });

    // With only global active, global handles Enter.
    expect(registry.dispatchKeyDown(enter).binding?.id).toBe("global-enter");
    expect(calls).toEqual(["global"]);

    // With list1 active, scoped binding wins over global.
    const releaseList = scopeStore.activate("inbox/list1");
    expect(registry.dispatchKeyDown(enter).binding?.id).toBe("list-enter");
    expect(calls).toEqual(["global", "list-handled"]);

    // When list handler declines (`handled: false`), dispatch falls through to global.
    listHandlerDecline = true;
    expect(registry.dispatchKeyDown(enter).binding?.id).toBe("global-enter");
    expect(calls).toEqual(["global", "list-handled", "list-declined", "global"]);

    // When list handler has `enabled: false`, dispatch skips it and falls through to global.
    listHandlerDecline = false;
    listHandlerEnabled = false;
    expect(registry.dispatchKeyDown(enter).binding?.id).toBe("global-enter");
    expect(calls).toEqual(["global", "list-handled", "list-declined", "global", "global"]);

    // When overlayOpen is true, overlay binding beats scoped binding.
    listHandlerEnabled = true;
    scopeStore.setContext({ overlayOpen: true });
    expect(registry.dispatchKeyDown(enter).binding?.id).toBe("modal-enter");
    expect(calls).toEqual(["global", "list-handled", "list-declined", "global", "global", "modal"]);

    releaseList();
    registry.dispose();
  });

  it("enforces editable: false on unmodified or Shift-only printable keys for both defaults and rebinds (D522)", () => {
    const scopeStore = createActionScopeStore({ mac: true, focusScope: "editable" });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });
    const calls: string[] = [];

    actionRegistry.registerAction({
      id: "inbox/archive",
      title: "Archive",
      run: () => {
        calls.push("archive");
      },
    });
    actionRegistry.registerAction({
      id: "inbox/help",
      title: "Help",
      run: () => {
        calls.push("help");
      },
    });
    actionRegistry.registerAction({
      id: "inbox/tab-next",
      title: "Tab Next",
      run: () => {
        calls.push("tab-next");
      },
    });

    registry.registerBindings([
      {
        id: "default-printable",
        actionId: "inbox/archive",
        combo: "J",
      },
      {
        id: "default-shift-printable",
        actionId: "inbox/help",
        combo: "Shift+?",
      },
      {
        id: "rebound-from-mod",
        actionId: "inbox/tab-next",
        combo: "Cmd+Shift+ArrowRight",
        when: { mac: true, editable: false },
      },
    ]);

    // Default printable keys do not fire in editable focusScope.
    expect(registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ" })).handled).toBe(false);
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "?", code: "Slash", shiftKey: true })).handled,
    ).toBe(false);

    // Rebinding to a Shift-only printable key preserves/enforces editable: false.
    registry.setOverrides({ "rebound-from-mod": "Shift+K" });
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "K", code: "KeyK", shiftKey: true })).handled,
    ).toBe(false);

    // Rebinding to a non-printable key like Alt+K drops the default editable: false guard.
    registry.setOverrides({ "rebound-from-mod": "Alt+K" });
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "˚", code: "KeyK", altKey: true })).handled,
    ).toBe(true);
    expect(calls).toEqual(["tab-next"]);

    // Printable keys are also blocked in terminal and command-center focus scopes.
    scopeStore.setContext({ focusScope: "terminal" });
    expect(registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ" })).handled).toBe(false);
    scopeStore.setContext({ focusScope: "command-center", commandCenter: true });
    expect(registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ" })).handled).toBe(false);

    // Outside editable/terminal/command-center scopes, default printable keys fire.
    scopeStore.setContext({ focusScope: "other", commandCenter: false });
    expect(registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ" })).handled).toBe(true);
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "?", code: "Slash", shiftKey: true })).handled,
    ).toBe(true);
    expect(calls).toEqual(["tab-next", "archive", "help"]);

    // Rebinding a default printable binding to a non-printable combo must use
    // the original input.when without synthetic terminal/commandCenter guards.
    registry.setOverrides({ "default-printable": "Mod+1" });
    expect(registry.getBinding("default-printable")?.when).toBeUndefined();
    scopeStore.setContext({ focusScope: "terminal" });
    expect(
      registry.dispatchKeyDown(keyEvent({ key: "1", code: "Digit1", metaKey: true })).handled,
    ).toBe(true);

    registry.dispose();
  });

  it("handles multi-step chords, ignores bare modifier presses, and resets on timeout", () => {
    vi.useFakeTimers();
    try {
      const scopeStore = createActionScopeStore({ mac: true });
      const actionRegistry = createActionRegistry({ scopeStore });
      const registry = createKeybindingRegistry({
        scopeStore,
        actionRegistry,
        chordTimeoutMs: 1000,
      });

      let ran = 0;
      actionRegistry.registerAction({
        id: "paseo/chord.test",
        title: "Chord Test",
        run: () => {
          ran += 1;
        },
      });
      registry.registerBinding({
        id: "chord-binding",
        actionId: "paseo/chord.test",
        combo: "Cmd+K Shift+J",
      });

      const step1 = registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true }));
      expect(step1.chordPending).toBe(true);
      expect(step1.preventDefault).toBe(true);
      expect(registry.getChordState()).toEqual({ step: 1, candidateIds: ["chord-binding"] });

      // Pressing Shift before Shift+J must not reset the pending chord.
      const modPress = registry.dispatchKeyDown(
        keyEvent({ key: "Shift", code: "ShiftLeft", shiftKey: true }),
      );
      expect(modPress.chordPending).toBe(true);
      expect(registry.getChordState().step).toBe(1);

      const step2 = registry.dispatchKeyDown(keyEvent({ key: "J", code: "KeyJ", shiftKey: true }));
      expect(step2.handled).toBe(true);
      expect(step2.chordPending).toBe(false);
      expect(ran).toBe(1);
      expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });

      // Timeout clears pending chord.
      registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true }));
      expect(registry.getChordState().step).toBe(1);
      vi.advanceTimersByTime(1000);
      expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });

      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("detects static conflicts accurately using whenClausesOverlap", () => {
    const scopeStore = createActionScopeStore();
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    registry.registerBindings([
      {
        id: "list1-archive",
        actionId: "inbox/list1.archive",
        combo: "Cmd+E",
        when: { scope: "inbox/list1" },
      },
      {
        id: "list2-archive",
        actionId: "inbox/list2.archive",
        combo: "Cmd+E",
        when: { scope: "inbox/list2" },
      },
      {
        id: "list1-duplicate",
        actionId: "inbox/list1.edit",
        combo: "Cmd+E",
        when: { scope: "inbox/list1" },
      },
      {
        id: "global-explorer",
        actionId: "paseo/explorer.toggle",
        combo: "Cmd+E",
        when: { mac: true },
      },
      {
        id: "non-mac-binding",
        actionId: "paseo/explorer.toggle.win",
        combo: "Cmd+E",
        when: { mac: false },
      },
      {
        id: "mod-b",
        actionId: "paseo/sidebar.left",
        combo: "Mod+B",
      },
    ]);

    // list1 vs list2 do not conflict.
    // Because list2-archive has no mac constraint, it conflicts with global-explorer on mac: true
    // and with non-mac-binding on mac: false.
    const list2MacConflicts = registry.findConflictsForBinding(
      {
        id: "list2-archive",
        combo: "Cmd+E",
        when: { scope: "inbox/list2" },
      },
      { mac: true },
    );
    expect(list2MacConflicts.map((c) => c.conflictingBinding.id)).toEqual(["global-explorer"]);

    const list2AllPlatformConflicts = registry.findConflictsForBinding("list2-archive");
    expect(list2AllPlatformConflicts.map((c) => c.conflictingBinding.id).sort()).toEqual([
      "global-explorer",
      "non-mac-binding",
    ]);

    // list1-archive conflicts with list1-duplicate (same scope) AND global-explorer (mac: true) AND non-mac-binding (mac: false).
    const list1Conflicts = registry.findConflictsForBinding("list1-archive", { mac: true });
    expect(list1Conflicts.map((c) => c.conflictingBinding.id).sort()).toEqual([
      "global-explorer",
      "list1-duplicate",
    ]);

    // non-mac-binding does not conflict with mac: true global-explorer, nor when queried with mac: true.
    expect(registry.findConflictsForBinding("non-mac-binding", { mac: true })).toEqual([]);

    // Proposed candidate Mod+B conflicts with Cmd+B on mac: true, not on mac: false.
    expect(
      registry
        .findConflictsForBinding({ combo: "Cmd+B", when: { mac: true } }, { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["mod-b"]);
    expect(
      registry.findConflictsForBinding({ combo: "Cmd+B", when: { mac: false } }, { mac: false }),
    ).toEqual([]);

    // getConflicts reports each conflicting pair once:
    // (list1-archive, list1-duplicate), (list1-archive, global-explorer),
    // (list2-archive, global-explorer), (list1-duplicate, global-explorer).
    const allMacConflicts = registry.getConflicts({ mac: true });
    expect(allMacConflicts).toHaveLength(4);
    registry.dispose();
  });

  it("distinguishes shortcuts sharing a physical code when their accepted keys do not overlap", () => {
    const scopeStore = createActionScopeStore();
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    registry.registerBindings([
      { id: "cmd-slash", actionId: "paseo/slash", combo: "Cmd+/", when: { mac: true } },
      { id: "cmd-question", actionId: "paseo/question", combo: "Cmd+?", when: { mac: true } },
      {
        id: "cmd-shift-slash",
        actionId: "paseo/shift.slash",
        combo: "Cmd+Shift+/",
        when: { mac: true },
      },
      {
        id: "cmd-shift-question",
        actionId: "paseo/shift.question",
        combo: "Cmd+Shift+?",
        when: { mac: true },
      },
      { id: "cmd-alt-slash", actionId: "paseo/alt.slash", combo: "Cmd+Alt+/", when: { mac: true } },
      {
        id: "cmd-alt-question",
        actionId: "paseo/alt.question",
        combo: "Cmd+Alt+?",
        when: { mac: true },
      },
    ]);

    // With Shift and Alt off, Cmd+/ only matches "/" and Cmd+? only matches "?".
    expect(registry.findConflictsForBinding("cmd-slash", { mac: true })).toEqual([]);
    expect(
      registry.findConflictsForBinding(
        { id: "cmd-question", combo: "Cmd+?", when: { mac: true } },
        { mac: true },
      ),
    ).toEqual([]);

    // With Shift on, Cmd+Shift+/ matches both "/" and "?" via shiftedKey, so it collides with Cmd+Shift+?.
    expect(
      registry
        .findConflictsForBinding("cmd-shift-slash", { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["cmd-shift-question"]);

    // With Alt on, both use physical Slash code fallback and collide.
    expect(
      registry
        .findConflictsForBinding("cmd-alt-slash", { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["cmd-alt-question"]);

    // Globally only the genuinely colliding pairs are reported.
    expect(registry.getConflicts({ mac: true })).toHaveLength(2);
    registry.dispose();
  });

  it("matches setOverrides editable stripping when previewing non-printable rebind conflicts", () => {
    const scopeStore = createActionScopeStore();
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    registry.registerBindings([
      {
        id: "pane-focus-left",
        actionId: "paseo/pane.focus.left",
        combo: "Cmd+Shift+ArrowLeft",
        when: { mac: true, editable: false },
      },
      {
        id: "editable-only-digit",
        actionId: "inbox/insert-snippet",
        combo: "Cmd+1",
        when: { mac: true, editable: true },
      },
      {
        id: "other-j",
        actionId: "inbox/other-j",
        combo: "J",
        when: { mac: true, focusScope: "other" },
      },
    ]);

    // Previewing a non-printable rebind for an existing binding strips editable: false,
    // matching setOverrides and detecting conflicts against editable: true bindings.
    expect(
      registry
        .findConflictsForBinding({ id: "pane-focus-left", combo: "Mod+1" }, { mac: true })
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["editable-only-digit"]);

    expect(
      registry
        .findConflictsForBinding(
          { combo: "Mod+1", when: { mac: true, editable: false }, isOverride: true },
          { mac: true },
        )
        .map((c) => c.conflictingBinding.id),
    ).toEqual(["editable-only-digit"]);

    // Previewing a printable rebind preserves editable: false, terminal: false, and commandCenter: false.
    const printableConflicts = registry.findConflictsForBinding(
      { id: "pane-focus-left", combo: "J" },
      { mac: true },
    );
    expect(printableConflicts.map((c) => c.conflictingBinding.id)).toEqual(["other-j"]);
    expect(printableConflicts[0]?.binding.when).toEqual({
      mac: true,
      editable: false,
      terminal: false,
      commandCenter: false,
    });

    registry.dispose();
  });

  it("falls through to single-key bindings when a chord action has no enabled handler", () => {
    const scopeStore = createActionScopeStore({ mac: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    let singleRuns = 0;
    let chordRuns = 0;
    let chordHandlerEnabled = false;

    // Chord action has no `run` — it relies on a mounted React handler.
    actionRegistry.registerAction({
      id: "inbox/chord.panel",
      title: "Chord Panel Action",
    });
    actionRegistry.registerAction({
      id: "paseo/command-center.toggle",
      title: "Toggle Command Center",
      run: () => {
        singleRuns += 1;
      },
    });

    registry.registerBindings([
      {
        id: "single-cmd-k",
        actionId: "paseo/command-center.toggle",
        combo: "Cmd+K",
      },
      {
        id: "chord-cmd-k-j",
        actionId: "inbox/chord.panel",
        combo: "Cmd+K J",
      },
    ]);

    const cmdK = keyEvent({ key: "k", code: "KeyK", metaKey: true });

    // 1. No mounted handler: prefix falls through directly to single-key Cmd+K without chordPending.
    const unmountedResult = registry.dispatchKeyDown(cmdK);
    expect(unmountedResult.handled).toBe(true);
    expect(unmountedResult.chordPending).toBe(false);
    expect(unmountedResult.binding?.id).toBe("single-cmd-k");
    expect(singleRuns).toBe(1);

    // 2. Mounted handler with enabled: false: still falls through to single-key Cmd+K.
    const unregisterHandler = actionRegistry.registerHandler(
      "inbox/chord.panel",
      () => {
        chordRuns += 1;
        return true;
      },
      { enabled: () => chordHandlerEnabled },
    );
    const disabledResult = registry.dispatchKeyDown(cmdK);
    expect(disabledResult.handled).toBe(true);
    expect(disabledResult.chordPending).toBe(false);
    expect(singleRuns).toBe(2);

    // 3. Mounted handler enabled: enters chordPending and completes on J.
    chordHandlerEnabled = true;
    const pendingResult = registry.dispatchKeyDown(cmdK);
    expect(pendingResult.chordPending).toBe(true);
    expect(registry.dispatchKeyDown(keyEvent({ key: "j", code: "KeyJ" })).handled).toBe(true);
    expect(chordRuns).toBe(1);

    unregisterHandler();
    registry.dispose();
  });

  it("batches registerBindings cleanup into a single rebuild and notification", () => {
    const scopeStore = createActionScopeStore({ mac: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    let notifications = 0;
    registry.subscribe(() => {
      notifications += 1;
    });

    const unregisterBatch = registry.registerBindings([
      { id: "b1", actionId: "paseo/a1", combo: "Cmd+1" },
      { id: "b2", actionId: "paseo/a2", combo: "Cmd+2" },
      { id: "b3", actionId: "paseo/a3", combo: "Cmd+3" },
    ]);
    expect(notifications).toBe(1);
    expect(registry.getBindings()).toHaveLength(3);

    unregisterBatch();
    unregisterBatch(); // Idempotent second call must not notify again.
    expect(notifications).toBe(2);
    expect(registry.getBindings()).toHaveLength(0);

    registry.dispose();
  });

  it("drops pending chord candidates when overridden or replaced with a different prefix", () => {
    const scopeStore = createActionScopeStore({ mac: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    let runs = 0;
    actionRegistry.registerAction({
      id: "inbox/chord.run",
      title: "Chord Run",
      run: () => {
        runs += 1;
      },
    });
    registry.registerBinding({
      id: "chord-main",
      actionId: "inbox/chord.run",
      combo: "Cmd+K J",
    });

    // Enter step 1 on Cmd+K.
    const step1 = registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true }));
    expect(step1.chordPending).toBe(true);
    expect(registry.getChordState()).toEqual({ step: 1, candidateIds: ["chord-main"] });

    // Override to a different prefix (Cmd+X L) while mid-chord: pending chord must reset.
    registry.setOverrides({ "chord-main": "Cmd+X L" });
    expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });
    expect(registry.dispatchKeyDown(keyEvent({ key: "l", code: "KeyL" })).handled).toBe(false);
    expect(runs).toBe(0);

    // Re-enter step 1 on Cmd+X, then re-register the same id: replaced entry must reset chord.
    registry.setOverrides({});
    registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true }));
    expect(registry.getChordState().step).toBe(1);
    registry.registerBinding({
      id: "chord-main",
      actionId: "inbox/chord.run",
      combo: "Cmd+K L",
    });
    expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });
    expect(registry.dispatchKeyDown(keyEvent({ key: "l", code: "KeyL" })).handled).toBe(false);
    expect(runs).toBe(0);

    registry.dispose();
  });

  it("does not reserve a chord prefix when the chord action is absent from ActionRegistry", () => {
    const scopeStore = createActionScopeStore({ mac: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    let singleRuns = 0;
    actionRegistry.registerAction({
      id: "paseo/command-center.toggle",
      title: "Toggle Command Center",
      run: () => {
        singleRuns += 1;
      },
    });

    registry.registerBindings([
      {
        id: "single-cmd-k",
        actionId: "paseo/command-center.toggle",
        combo: "Cmd+K",
      },
      {
        id: "chord-unregistered-action",
        actionId: "inbox/missing.action",
        combo: "Cmd+K J",
      },
    ]);

    const result = registry.dispatchKeyDown(keyEvent({ key: "k", code: "KeyK", metaKey: true }));
    expect(result.handled).toBe(true);
    expect(result.chordPending).toBe(false);
    expect(result.binding?.id).toBe("single-cmd-k");
    expect(singleRuns).toBe(1);
    expect(registry.getChordState()).toEqual({ step: 0, candidateIds: [] });

    registry.dispose();
  });

  it("commits registerBindings atomically without leaving partial entries on parse error", () => {
    const scopeStore = createActionScopeStore({ mac: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    let notifications = 0;
    registry.subscribe(() => {
      notifications += 1;
    });

    expect(() =>
      registry.registerBindings([
        { id: "valid-first", actionId: "paseo/a1", combo: "Cmd+1" },
        { id: "invalid-second", actionId: "paseo/a2", combo: "Cmd+NotARealKey" },
      ]),
    ).toThrow();

    expect(registry.getBindings()).toEqual([]);
    expect(registry.getBinding("valid-first")).toBeNull();
    expect(notifications).toBe(0);

    registry.dispose();
  });
});
