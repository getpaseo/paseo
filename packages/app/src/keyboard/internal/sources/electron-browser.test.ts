import { describe, expect, it } from "vitest";
import {
  attachElectronBrowserSource,
  buildBrowserKeyboardPolicy,
  parseBrowserShortcutInput,
  shouldPublishBrowserShortcutPolicy,
} from "./electron-browser";
import { buildEffectiveBindings, resolveKeyboardShortcut } from "../../keyboard-shortcuts";

describe("buildBrowserKeyboardPolicy", () => {
  it("publishes only chord starts while no browser chord is pending", () => {
    const bindings = buildEffectiveBindings({
      "workspace-tab-new-ctrl-t-non-mac": "Ctrl+Y",
      "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+F12 Ctrl+F11",
    });

    const policy = buildBrowserKeyboardPolicy({
      bindings,
      isMac: false,
      usesDesktopBindings: true,
    });

    expect(policy.prefixes).toContainEqual({
      alt: false,
      code: "KeyY",
      control: true,
      key: "y",
      meta: false,
      shift: false,
    });
    expect(policy.prefixes).toContainEqual({
      alt: false,
      code: "F12",
      control: true,
      meta: false,
      shift: false,
    });
    expect(policy.prefixes).not.toContainEqual({
      alt: false,
      code: "F11",
      control: true,
      meta: false,
      shift: false,
    });
  });

  it("publishes a chord continuation only after its browser start crosses the boundary", () => {
    const bindings = buildEffectiveBindings({
      "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+F12 Ctrl+F11",
    });
    const chordIndex = bindings.findIndex(
      (binding) => binding.id === "workspace-terminal-new-ctrl-shift-t-non-mac",
    );

    const policy = buildBrowserKeyboardPolicy({
      bindings,
      chordState: { candidateIndices: [chordIndex], step: 1, timeoutId: null },
      isMac: false,
      usesDesktopBindings: true,
    });

    expect(policy.prefixes).toEqual([
      {
        alt: false,
        code: "F11",
        control: true,
        meta: false,
        shift: false,
      },
    ]);
    expect(policy.menuPrefixes).toContainEqual({
      alt: false,
      code: "KeyW",
      control: true,
      key: "w",
      meta: false,
      shift: false,
    });

    const result = resolveKeyboardShortcut({
      event: {
        altKey: false,
        code: "F11",
        ctrlKey: true,
        key: "F11",
        metaKey: false,
        repeat: false,
        shiftKey: false,
      },
      context: {
        commandCenterOpen: false,
        focusScope: "browser",
        usesDesktopBindings: true,
        isMac: false,
      },
      chordState: { candidateIndices: [chordIndex], step: 1, timeoutId: null },
      onChordReset: () => undefined,
      bindings,
    });

    expect(result.match?.action).toBe("workspace.terminal.new");
  });

  it("rejects an entire chord when a continuation cannot cross the browser boundary", () => {
    const bindings = buildEffectiveBindings({
      "settings-toggle-ctrl-comma-non-mac": "Ctrl+F10 F9",
    });

    const policy = buildBrowserKeyboardPolicy({
      bindings,
      isMac: false,
      usesDesktopBindings: true,
    });

    expect(policy.prefixes).not.toContainEqual({
      alt: false,
      code: "F10",
      control: true,
      meta: false,
      shift: false,
    });
    expect(policy.prefixes).not.toContainEqual({
      alt: false,
      code: "F9",
      control: false,
      meta: false,
      shift: false,
    });
  });

  it("publishes Mod bindings for the current shortcut platform", () => {
    const bindings = buildEffectiveBindings({
      "workspace-tab-new-cmd-t-mac": "Mod+Y",
    });

    expect(
      buildBrowserKeyboardPolicy({ bindings, isMac: true, usesDesktopBindings: true }).prefixes,
    ).toContainEqual({
      alt: false,
      code: "KeyY",
      control: false,
      key: "y",
      meta: true,
      shift: false,
    });
  });

  it("keeps Ctrl+W out of the window menu after the tab-close shortcut is remapped", () => {
    const bindings = buildEffectiveBindings({
      "workspace-tab-close-current-ctrl-w-non-mac": "Ctrl+Y",
    });

    const policy = buildBrowserKeyboardPolicy({
      bindings,
      isMac: false,
      usesDesktopBindings: true,
    });

    expect(policy.prefixes).not.toContainEqual({
      alt: false,
      code: "KeyW",
      control: true,
      key: "w",
      meta: false,
      shift: false,
    });
    expect(policy.menuPrefixes).toContainEqual({
      alt: false,
      code: "KeyW",
      control: true,
      key: "w",
      meta: false,
      shift: false,
    });
  });

  it("leaves macOS browser back and forward shortcuts in the guest", () => {
    const bindings = buildEffectiveBindings({});

    const policy = buildBrowserKeyboardPolicy({ bindings, isMac: true, usesDesktopBindings: true });

    for (const code of ["BracketLeft", "BracketRight"]) {
      expect(policy.prefixes).not.toContainEqual({
        alt: false,
        code,
        control: false,
        key: code === "BracketLeft" ? "[" : "]",
        meta: true,
        shift: false,
      });
    }
  });

  it("marks editable-only exclusions for enforcement inside the guest", () => {
    const bindings = buildEffectiveBindings({});
    const policy = buildBrowserKeyboardPolicy({ bindings, isMac: true, usesDesktopBindings: true });

    expect(policy.prefixes).toContainEqual({
      alt: false,
      code: "ArrowLeft",
      control: false,
      editable: false,
      meta: true,
      shift: true,
    });
  });

  it("does not publish plain browser keys", () => {
    const bindings = buildEffectiveBindings({});
    const policy = buildBrowserKeyboardPolicy({
      bindings,
      isMac: false,
      usesDesktopBindings: true,
    });

    expect(policy.prefixes).not.toContainEqual({
      alt: false,
      code: "Enter",
      control: false,
      meta: false,
      shift: false,
    });
    expect(policy.prefixes).not.toContainEqual({
      alt: false,
      code: "Slash",
      control: false,
      meta: false,
      shift: true,
    });
  });

  it("publishes Cmd+B with its logical key for non-QWERTY layouts", () => {
    const bindings = buildEffectiveBindings({});
    const policy = buildBrowserKeyboardPolicy({ bindings, isMac: true, usesDesktopBindings: true });

    expect(policy.prefixes).toContainEqual({
      alt: false,
      code: "KeyB",
      control: false,
      key: "b",
      meta: true,
      shift: false,
    });
  });

  it("publishes the physical code needed for macOS Option shortcuts", () => {
    const bindings = buildEffectiveBindings({});
    const policy = buildBrowserKeyboardPolicy({ bindings, isMac: true, usesDesktopBindings: true });

    expect(policy.prefixes).toContainEqual({
      alt: true,
      code: "KeyT",
      control: false,
      key: "t",
      meta: true,
      shift: false,
    });
  });
});

describe("shouldPublishBrowserShortcutPolicy", () => {
  it("restores the initial browser policy when a host key resets a pending chord", () => {
    expect(
      shouldPublishBrowserShortcutPolicy({
        isBrowserInput: false,
        previousChordState: { candidateIndices: [1], step: 1, timeoutId: null },
        nextChordState: { candidateIndices: [], step: 0, timeoutId: null },
      }),
    ).toBe(true);
  });
});

describe("parseBrowserShortcutInput", () => {
  it("normalizes browser shortcut input without losing its identity", () => {
    expect(
      parseBrowserShortcutInput({
        browserId: "browser-1",
        key: "t",
        code: "KeyT",
        meta: false,
        control: true,
        shift: false,
        alt: false,
      }),
    ).toEqual({
      browserId: "browser-1",
      key: "t",
      code: "KeyT",
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      repeat: false,
    });
  });

  it("keeps browser identities exact", () => {
    expect(
      parseBrowserShortcutInput({
        browserId: " browser-1 ",
        key: "t",
        code: "KeyT",
        meta: false,
        control: true,
        shift: false,
        alt: false,
      }),
    ).toMatchObject({ browserId: " browser-1 " });
  });

  it.each([
    {
      name: "a missing browser identity",
      payload: {
        key: "t",
        code: "KeyT",
        meta: false,
        control: true,
        shift: false,
        alt: false,
      },
    },
    {
      name: "a malformed repeat flag",
      payload: {
        browserId: "browser-1",
        key: "t",
        code: "KeyT",
        meta: false,
        control: true,
        shift: false,
        alt: false,
        repeat: "yes",
      },
    },
  ])("rejects $name", ({ payload }) => {
    expect(parseBrowserShortcutInput(payload)).toBeNull();
  });
});

describe("Electron guest source through shared resolution", () => {
  it("replays guest input through user rebinds and preserves focus restoration", async () => {
    const { createKeyboardPipeline } = await import("../pipeline");
    const { createOverlayRegistry } = await import("../overlays");
    const actions: string[] = [];
    const restored: string[] = [];
    let receive: (payload: unknown) => void = () => {};
    const pipeline = createKeyboardPipeline({
      getContext: () => ({ isMac: true, usesDesktopBindings: true, commandCenterOpen: false }),
      getBindings: () => buildEffectiveBindings({ "command-center-toggle-cmd-k-mac": "Cmd+J" }),
      isCapturing: () => false,
      overlays: createOverlayRegistry(),
      dispatch: (match, input) => {
        actions.push(match.action);
        input.captureFocusRestore();
        return true;
      },
    });
    const detach = attachElectronBrowserSource(
      {
        subscribe(handler) {
          receive = handler;
          return () => {
            receive = () => {};
          };
        },
        captureFocusRestore: (id) => restored.push(id),
      },
      {
        keyDown: pipeline.keyDown,
        keyUp() {},
        blur() {},
        commandCenterOpen: () => false,
        subscribeCommandCenter: () => () => {},
      },
    );
    receive({
      browserId: "tab-1",
      key: "j",
      code: "KeyJ",
      alt: false,
      control: false,
      meta: true,
      shift: false,
    });
    expect(actions).toEqual(["command-center.toggle"]);
    expect(restored).toEqual(["tab-1"]);
    detach();
    pipeline.dispose();
  });

  it("publishes Ctrl+Tab and Ctrl+Shift+Tab and forwards guest keyUp payloads", () => {
    const bindings = buildEffectiveBindings({});
    const policy = buildBrowserKeyboardPolicy({ bindings, isMac: true, usesDesktopBindings: true });

    expect(policy.prefixes).toContainEqual({
      alt: false,
      code: "Tab",
      control: true,
      holdRelease: true,
      meta: false,
      shift: false,
    });
    expect(policy.prefixes).toContainEqual({
      alt: false,
      code: "Tab",
      control: true,
      holdRelease: true,
      meta: false,
      shift: true,
    });
    // Unrelated shortcuts must not request hold-release / pending-Escape capture.
    const unrelatedWithHoldRelease = policy.prefixes.filter(
      (prefix) => prefix.holdRelease === true && prefix.code !== "Tab",
    );
    expect(unrelatedWithHoldRelease).toEqual([]);

    const keyUps: Array<{ key: string; code: string; ctrlKey: boolean }> = [];
    let receive: (payload: unknown) => void = () => {};
    const detach = attachElectronBrowserSource(
      {
        subscribe(handler) {
          receive = handler;
          return () => {
            receive = () => {};
          };
        },
        captureFocusRestore() {},
      },
      {
        keyDown() {},
        keyUp(event) {
          keyUps.push({ key: event.key, code: event.code, ctrlKey: event.ctrlKey });
        },
        blur() {},
        commandCenterOpen: () => false,
        subscribeCommandCenter: () => () => {},
      },
    );

    receive({
      browserId: "tab-1",
      key: "Control",
      code: "ControlLeft",
      alt: false,
      control: false,
      meta: false,
      phase: "up",
      shift: false,
    });
    expect(keyUps).toEqual([{ key: "Control", code: "ControlLeft", ctrlKey: false }]);
    detach();
  });
});

describe("buildBrowserKeyboardPolicyFromRegistry", () => {
  it("builds guest prefixes from KeybindingRegistry + ActionScopeStore including chord steps and editable guards", async () => {
    const { buildBrowserKeyboardPolicyFromRegistry } = await import("./electron-browser");
    const { createActionScopeStore } = await import("../action-scope-store");
    const { createActionRegistry } = await import("../action-registry");
    const { createKeybindingRegistry } = await import("../keybinding-registry");

    const scopeStore = createActionScopeStore({ mac: true, desktop: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    actionRegistry.registerAction({
      id: "paseo/chord.test",
      title: "Chord Test",
      run: () => {},
    });

    registry.registerBindings([
      {
        id: "pane-focus-left",
        actionId: "paseo/pane.focus.left",
        combo: "Cmd+Shift+ArrowLeft",
        when: { mac: true, editable: false },
      },
      {
        id: "scoped-action",
        actionId: "inbox/refresh",
        combo: "Cmd+R",
        when: { scope: "inbox/list1" },
      },
      {
        id: "chord-action",
        actionId: "paseo/chord.test",
        combo: "Cmd+F12 Cmd+F11",
      },
    ]);

    const idlePolicy = buildBrowserKeyboardPolicyFromRegistry({
      registry,
      scopeStore,
      isMac: true,
      desktop: true,
    });
    expect(idlePolicy.prefixes).toContainEqual({
      alt: false,
      code: "ArrowLeft",
      control: false,
      editable: false,
      meta: true,
      shift: true,
    });
    expect(idlePolicy.prefixes).toContainEqual({
      alt: false,
      code: "F12",
      control: false,
      meta: true,
      shift: false,
    });
    expect(idlePolicy.prefixes.some((p) => p.code === "KeyR")).toBe(false);

    const releaseScope = scopeStore.activate("inbox/list1");
    const scopedPolicy = buildBrowserKeyboardPolicyFromRegistry({
      registry,
      scopeStore,
      isMac: true,
      desktop: true,
    });
    expect(scopedPolicy.prefixes).toContainEqual({
      alt: false,
      code: "KeyR",
      control: false,
      key: "r",
      meta: true,
      shift: false,
    });

    registry.dispatchKeyDown({
      key: "F12",
      code: "F12",
      altKey: false,
      ctrlKey: false,
      metaKey: true,
      shiftKey: false,
      repeat: false,
    });
    const chordPolicy = buildBrowserKeyboardPolicyFromRegistry({
      registry,
      scopeStore,
      isMac: true,
      desktop: true,
    });
    expect(chordPolicy.prefixes).toEqual([
      {
        alt: false,
        code: "F11",
        control: false,
        meta: true,
        shift: false,
      },
    ]);

    releaseScope();
    registry.dispose();
  });

  it("sets holdRelease on workspace.switcher.cycle prefixes from the registry", async () => {
    const { buildBrowserKeyboardPolicyFromRegistry } = await import("./electron-browser");
    const { createActionScopeStore } = await import("../action-scope-store");
    const { createActionRegistry } = await import("../action-registry");
    const { createKeybindingRegistry } = await import("../keybinding-registry");

    const scopeStore = createActionScopeStore({ mac: true, desktop: true });
    const actionRegistry = createActionRegistry({ scopeStore });
    const registry = createKeybindingRegistry({ scopeStore, actionRegistry });

    registry.registerBindings([
      {
        id: "workspace-switcher-cycle",
        actionId: "workspace.switcher.cycle",
        combo: "Ctrl+Tab",
        when: { mac: true },
      },
    ]);

    const policy = buildBrowserKeyboardPolicyFromRegistry({
      registry,
      scopeStore,
      isMac: true,
      desktop: true,
    });

    expect(policy.prefixes).toContainEqual({
      alt: false,
      code: "Tab",
      control: true,
      holdRelease: true,
      meta: false,
      shift: false,
    });

    registry.dispose();
  });
});
