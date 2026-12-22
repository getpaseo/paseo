import { describe, expect, it } from "vitest";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import type { SwitcherWorkspaceCandidate } from "@/workspace-switcher/internal/candidates";
import { createWorkspaceSwitcherSession } from "@/workspace-switcher/internal/session";
import { focusSurfaces } from "./internal/focus-surfaces";
import { createKeyboardPipeline } from "./internal/pipeline";
import { overlays } from "./internal/overlays";
import { createHardwareKeyboardSource } from "./internal/sources/native";
import * as gpuiHardware from "./internal/sources/hardware.gpui";

// The `nativeEvent` GPUI gives a root view's `onKeyDown`: web key names, the
// physical `code`, and `metaKey` for Command on macOS.
function gpuiKey(
  key: string,
  code: string,
  modifiers: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean },
) {
  return {
    key,
    code,
    repeat: false,
    altKey: false,
    shiftKey: modifiers.shiftKey ?? false,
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

function workspaceCandidate(id: string): SwitcherWorkspaceCandidate {
  return {
    serverId: "host-a",
    workspaceId: id,
    workspaceKey: `host-a:${id}`,
    name: `Workspace ${id}`,
    title: `Workspace ${id}`,
    project: { viewKey: "proj-1", name: "paseo", id: "proj-1", repoRoot: "/repo" },
    currentBranch: `feat/${id}`,
    prHint: null,
    changeRequestNumber: null,
    activityAt: new Date("2026-12-05T00:00:00Z"),
    background: false,
    archivingAt: null,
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

  it("dispatches Cmd+Shift+W to close the focused pane on macOS regardless of key case or focus scope", () => {
    const shortcuts = attachGpuiShortcuts(true);
    try {
      gpuiHardware.forwardGpuiKeyEvent(
        gpuiKey("W", "KeyW", { metaKey: true, shiftKey: true }),
        "down",
      );
      const releaseComposerFocus = focusSurfaces.declare("message-input");
      try {
        gpuiHardware.forwardGpuiKeyEvent(
          gpuiKey("w", "KeyW", { metaKey: true, shiftKey: true }),
          "down",
        );
      } finally {
        releaseComposerFocus();
      }

      expect(shortcuts.ranIds()).toEqual([
        "paseo/workspace.pane.close",
        "paseo/workspace.pane.close",
      ]);
    } finally {
      shortcuts.dispose();
    }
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

  it("commits the workspace switcher when the runtime reports Control released", () => {
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      onCommit: (target) => committed.push(target.workspaceId),
    });
    const detach = createHardwareKeyboardSource({
      subscribe: gpuiHardware.subscribeHardwareKeyboard,
      setOverlayKeys: gpuiHardware.setHardwareKeyboardOverlayKeys,
      setClaimedShortcuts: gpuiHardware.setHardwareKeyboardClaimedShortcuts,
    }).attach({
      keyDown: () => {},
      keyUp: (event) => session.handleKeyUp(event),
      blur: () => {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });
    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      currentWorkspace: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [workspaceCandidate("a"), workspaceCandidate("b")],
    });
    expect(session.getSnapshot().phase).toBe("pending");

    // GPUI reports a bare modifier release as a key-up of the modifier itself,
    // with its own flag already cleared.
    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("Control", "ControlLeft", { ctrlKey: false }), "up");

    expect(committed).toEqual(["b"]);
    expect(session.getSnapshot().phase).toBe("idle");
    detach();
  });
});
