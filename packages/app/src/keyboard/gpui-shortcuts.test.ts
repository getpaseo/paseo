import { describe, expect, it } from "vitest";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import { createKeyboardPipeline } from "./internal/pipeline";
import { overlays } from "./internal/overlays";
import { createHardwareKeyboardSource } from "./internal/sources/native";
import * as gpuiHardware from "./internal/sources/hardware.gpui";

// The `nativeEvent` GPUI gives a root view's `onKeyDown`: web key names, the
// physical `code`, and `metaKey` for Command on macOS.
function gpuiKey(key: string, code: string, modifiers: { metaKey?: boolean; ctrlKey?: boolean }) {
  return {
    key,
    code,
    repeat: false,
    altKey: false,
    shiftKey: false,
    metaKey: modifiers.metaKey ?? false,
    ctrlKey: modifiers.ctrlKey ?? false,
  };
}

function attachGpuiShortcuts(isMac: boolean) {
  const core = createRecordingCoreRegistries();
  const pipeline = createKeyboardPipeline({
    getContext: () => ({ isMac, usesDesktopBindings: true, commandCenterOpen: false }),
    keybindings: core.keybindings,
    isCapturing: () => false,
    overlays,
  });
  const source = createHardwareKeyboardSource({
    subscribe: gpuiHardware.subscribeHardwareKeyboard,
    setOverlayKeys: gpuiHardware.setHardwareKeyboardOverlayKeys,
    setClaimedShortcuts: gpuiHardware.setHardwareKeyboardClaimedShortcuts,
  });
  const detach = source.attach({
    keyDown: (input) => pipeline.keyDown(input),
    keyUp: () => {},
    blur: () => {},
    commandCenterOpen: () => false,
    subscribeCommandCenter: () => () => {},
    activeScopes: () => [],
    subscribeScopes: () => () => {},
  });
  return {
    ranIds: core.ranIds,
    dispose() {
      detach();
      pipeline.dispose();
    },
  };
}

describe("GPUI keyboard shortcuts", () => {
  it("runs Cmd shortcuts from the root view's key events on macOS", () => {
    const shortcuts = attachGpuiShortcuts(true);

    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("k", "KeyK", { metaKey: true }), "down");
    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("n", "KeyN", { ctrlKey: true }), "down");
    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("2", "Digit2", { metaKey: true }), "down");

    expect(shortcuts.ranIds()).toEqual([
      "paseo/command-center.toggle",
      "paseo/workspace.navigate.index",
    ]);
    shortcuts.dispose();
  });

  it("runs Ctrl shortcuts from the root view's key events on Linux and Windows", () => {
    const shortcuts = attachGpuiShortcuts(false);

    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("k", "KeyK", { metaKey: true }), "down");
    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("k", "KeyK", { ctrlKey: true }), "down");

    expect(shortcuts.ranIds()).toEqual(["paseo/command-center.toggle"]);
    shortcuts.dispose();
  });

  it("stops delivering keys once the shortcut source detaches", () => {
    const shortcuts = attachGpuiShortcuts(true);
    shortcuts.dispose();

    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("k", "KeyK", { metaKey: true }), "down");

    expect(shortcuts.ranIds()).toEqual([]);
  });

  it("reports a hardware keyboard, since a desktop window always has one", () => {
    expect(gpuiHardware.getHardwareKeyboardPresent()).toBe(true);
  });
});
