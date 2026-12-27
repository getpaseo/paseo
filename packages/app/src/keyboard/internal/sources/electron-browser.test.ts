import { describe, expect, it } from "vitest";
import {
  attachElectronBrowserSource,
  buildBrowserKeyboardPolicy,
  parseBrowserShortcutInput,
  shouldPublishBrowserShortcutPolicy,
} from "./electron-browser";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import type { ShortcutOverrides } from "../../shortcut-override-store";

function effectiveBindings(overrides: ShortcutOverrides) {
  return createRecordingCoreRegistries(overrides).keybindings.getBindings();
}

describe("buildBrowserKeyboardPolicy", () => {
  it("publishes only chord starts while no browser chord is pending", () => {
    const bindings = effectiveBindings({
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
    const overrides = { "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+F12 Ctrl+F11" };
    const core = createRecordingCoreRegistries(overrides);
    const bindings = core.keybindings.getBindings();

    const policy = buildBrowserKeyboardPolicy({
      bindings,
      chordState: { candidateIds: ["workspace-terminal-new-ctrl-shift-t-non-mac"], step: 1 },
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

    const browserContext = {
      commandCenterOpen: false,
      focusScope: "browser" as const,
      usesDesktopBindings: true,
      isMac: false,
    };
    const ctrlKey = (key: string) => ({
      altKey: false,
      code: key,
      ctrlKey: true,
      key,
      metaKey: false,
      repeat: false,
      shiftKey: false,
    });
    core.keybindings.dispatchKeyDown(ctrlKey("F12"), browserContext);
    core.keybindings.dispatchKeyDown(ctrlKey("F11"), browserContext);

    expect(core.ranIds()).toEqual(["paseo/workspace.terminal.new"]);
    core.keybindings.dispose();
  });

  it("rejects an entire chord when a continuation cannot cross the browser boundary", () => {
    const bindings = effectiveBindings({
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
    const bindings = effectiveBindings({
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
    const bindings = effectiveBindings({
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
    const bindings = effectiveBindings({});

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
    const bindings = effectiveBindings({});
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
    const bindings = effectiveBindings({});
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
    const bindings = effectiveBindings({});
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

  it("publishes Cmd+J / Ctrl+J and both silent Backquote aliases, dropping the aliases when New terminal is overridden", () => {
    const macPolicy = buildBrowserKeyboardPolicy({
      bindings: effectiveBindings({}),
      isMac: true,
      usesDesktopBindings: true,
    });
    expect(macPolicy.prefixes).toContainEqual({
      alt: false,
      code: "KeyJ",
      control: false,
      key: "j",
      meta: true,
      shift: false,
    });
    expect(macPolicy.prefixes).toContainEqual({
      alt: false,
      code: "Backquote",
      control: true,
      key: "`",
      meta: false,
      shift: false,
      shiftedKey: "~",
    });
    expect(macPolicy.prefixes).toContainEqual({
      alt: false,
      code: "Backquote",
      control: true,
      key: "`",
      meta: false,
      shift: true,
      shiftedKey: "~",
    });

    const nonMacPolicy = buildBrowserKeyboardPolicy({
      bindings: effectiveBindings({}),
      isMac: false,
      usesDesktopBindings: true,
    });
    expect(nonMacPolicy.prefixes).toContainEqual({
      alt: false,
      code: "KeyJ",
      control: true,
      key: "j",
      meta: false,
      shift: false,
    });
    expect(nonMacPolicy.prefixes).toContainEqual({
      alt: false,
      code: "Backquote",
      control: true,
      key: "`",
      meta: false,
      shift: false,
      shiftedKey: "~",
    });
    expect(nonMacPolicy.prefixes).toContainEqual({
      alt: false,
      code: "Backquote",
      control: true,
      key: "`",
      meta: false,
      shift: true,
      shiftedKey: "~",
    });

    const overriddenPolicy = buildBrowserKeyboardPolicy({
      bindings: effectiveBindings({ "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+Alt+Y" }),
      isMac: false,
      usesDesktopBindings: true,
    });
    expect(
      overriddenPolicy.prefixes.filter((prefix) => prefix.code === "Backquote" && prefix.control),
    ).toEqual([]);
  });

  it("publishes the physical code needed for macOS Option shortcuts", () => {
    const bindings = effectiveBindings({});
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
        previousChordState: { candidateIds: ["agent-interrupt"], step: 1 },
        nextChordState: { candidateIds: [], step: 0 },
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
    const core = createRecordingCoreRegistries({ "command-center-toggle-cmd-k-mac": "Cmd+J" });
    const restored: string[] = [];
    let receive: (payload: unknown) => void = () => {};
    const pipeline = createKeyboardPipeline({
      getContext: () => ({ isMac: true, usesDesktopBindings: true, commandCenterOpen: false }),
      keybindings: core.keybindings,
      isCapturing: () => false,
      overlays: createOverlayRegistry(),
      handled: (_result, input) => input.captureFocusRestore(),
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
        activeScopes: () => [],
        subscribeScopes: () => () => {},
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
    expect(core.ranIds()).toEqual(["paseo/command-center.toggle"]);
    expect(restored).toEqual(["tab-1"]);
    detach();
    pipeline.dispose();
  });

  it("publishes Ctrl+Tab and Ctrl+Shift+Tab and forwards guest keyUp payloads", () => {
    const bindings = effectiveBindings({});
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
        activeScopes: () => [],
        subscribeScopes: () => () => {},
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
