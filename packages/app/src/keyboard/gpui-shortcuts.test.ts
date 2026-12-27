import { describe, expect, it, onTestFinished } from "vitest";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import type {
  SwitcherCandidate,
  SwitcherWorkspaceCandidate,
} from "@/workspace-switcher/internal/candidates";
import { createWorkspaceSwitcherSession } from "@/workspace-switcher/internal/session";
import { focusSurfaces } from "./internal/focus-surfaces";
import { createKeyboardPipeline } from "./internal/pipeline";
import { overlays } from "./internal/overlays";
import type { ClaimedShortcut } from "./internal/sources/hardware";
import { createHardwareKeyboardSource } from "./internal/sources/native";
import * as gpuiHardware from "./internal/sources/hardware.gpui";
import type { ShortcutOverrides } from "./shortcut-override-store";

function idOf(candidate: SwitcherCandidate): string {
  return candidate.kind === "workspace" ? candidate.workspaceId : candidate.screenId;
}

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

const gpuiKeySource = {
  claimPolicy: gpuiHardware.hardwareKeyboardClaimPolicy,
  subscribe: gpuiHardware.subscribeHardwareKeyboard,
  setOverlayKeys: gpuiHardware.setHardwareKeyboardOverlayKeys,
  setClaimedShortcuts: gpuiHardware.setHardwareKeyboardClaimedShortcuts,
};

function attachGpuiShortcuts(isMac: boolean, overrides: ShortcutOverrides = {}) {
  const core = createRecordingCoreRegistries(overrides);
  const pipeline = createKeyboardPipeline({
    getContext: () => ({ isMac, usesDesktopBindings: true, commandCenterOpen: false }),
    keybindings: core.keybindings,
    isCapturing: () => false,
    overlays,
  });
  const source = createHardwareKeyboardSource(gpuiKeySource);
  const detach = source.attach({
    keyDown: (input) => pipeline.keyDown(input),
    keyUp: () => {},
    blur: () => {},
    commandCenterOpen: () => false,
    subscribeCommandCenter: () => () => {},
    activeScopes: () => core.scopes.getActiveScopes(),
    subscribeScopes: (listener) => core.scopes.subscribe(listener),
  });
  const publishBindings = () =>
    source.publishPolicy({
      bindings: core.keybindings.getBindings(),
      chordState: { step: 0, candidateIds: [] },
      isMac,
      usesDesktopBindings: true,
      enabled: true,
    });
  publishBindings();
  return {
    ranIds: core.ranIds,
    scopes: core.scopes,
    bindInScope(scope: string, combo: string) {
      const actionId = `${scope}.run` as const;
      core.actions.registerAction({ id: actionId, title: actionId, run() {} });
      core.keybindings.registerBinding({
        id: actionId,
        owner: scope,
        actionId,
        combo,
        when: { scope },
      });
      publishBindings();
    },
    rebind(next: ShortcutOverrides) {
      core.keybindings.setOverrides(next);
      publishBindings();
    },
    dispose() {
      detach();
      pipeline.dispose();
    },
  };
}

/** A native view's subscription to the shortcuts it has to leave to the app. */
function watchClaims() {
  let claims: readonly ClaimedShortcut[] = [];
  const unsubscribe = gpuiHardware.subscribeHardwareKeyboardClaimedShortcuts((next) => {
    claims = next;
  });
  return {
    unsubscribe,
    names: () =>
      claims.map((claim) =>
        [
          claim.ctrl && "Ctrl",
          claim.meta && "Meta",
          claim.alt && "Alt",
          claim.shift && "Shift",
          claim.code,
        ]
          .filter(Boolean)
          .join("+"),
      ),
  };
}

/** What a view is told while the terminal holds focus. */
function terminalViewClaims(isMac: boolean) {
  const releaseTerminal = focusSurfaces.declare("terminal");
  const shortcuts = attachGpuiShortcuts(isMac);
  const view = watchClaims();
  const names = view.names();
  shortcuts.dispose();
  const afterDetach = view.names();
  view.unsubscribe();
  releaseTerminal();
  return { names, afterDetach };
}

function workspaceCandidate(id: string): SwitcherWorkspaceCandidate {
  return {
    kind: "workspace",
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

  it("hands a focused terminal view the Cmd shortcuts on macOS", () => {
    const { names, afterDetach } = terminalViewClaims(true);

    expect(names).toEqual(
      expect.arrayContaining([
        "Meta+KeyJ",
        "Meta+KeyK",
        "Meta+KeyW",
        "Meta+Digit1",
        "Ctrl+Backquote",
        "Ctrl+Shift+Backquote",
      ]),
    );
    expect(names).not.toContain("Meta+KeyC");
    expect(names).not.toContain("Meta+KeyV");
    expect(afterDetach).toEqual([]);
  });

  it("leaves a focused terminal view its Ctrl keys on Linux and Windows", () => {
    const { names } = terminalViewClaims(false);

    expect(names).toEqual(
      expect.arrayContaining(["Ctrl+Backquote", "Ctrl+Shift+Backquote", "Alt+Digit1"]),
    );
    for (const terminalKey of ["Ctrl+KeyC", "Ctrl+KeyJ", "Ctrl+KeyK", "Ctrl+KeyW"]) {
      expect(names).not.toContain(terminalKey);
    }
  });

  it("keeps a subscribed view current as focus and bindings change", () => {
    const shortcuts = attachGpuiShortcuts(false);
    onTestFinished(shortcuts.dispose);
    const view = watchClaims();
    onTestFinished(view.unsubscribe);
    expect(view.names()).toContain("Ctrl+KeyK");

    const releaseTerminal = focusSurfaces.declare("terminal");
    onTestFinished(releaseTerminal);
    expect(view.names()).not.toContain("Ctrl+KeyK");

    releaseTerminal();
    expect(view.names()).toContain("Ctrl+KeyK");

    shortcuts.rebind({ "command-center-toggle-ctrl-k-non-mac": "Ctrl+J" });
    expect(view.names()).toContain("Ctrl+KeyJ");
    expect(view.names()).not.toContain("Ctrl+KeyK");
    gpuiHardware.forwardGpuiKeyEvent(gpuiKey("j", "KeyJ", { ctrlKey: true }), "down");
    expect(shortcuts.ranIds()).toEqual(["paseo/command-center.toggle"]);
  });

  it("stops claiming the silent terminal Backquote aliases when New terminal is overridden", () => {
    const releaseTerminal = focusSurfaces.declare("terminal");
    onTestFinished(releaseTerminal);
    const shortcuts = attachGpuiShortcuts(false);
    onTestFinished(shortcuts.dispose);
    const view = watchClaims();
    onTestFinished(view.unsubscribe);

    expect(view.names()).toEqual(
      expect.arrayContaining(["Ctrl+Backquote", "Ctrl+Shift+Backquote"]),
    );

    shortcuts.rebind({ "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+Alt+Y" });
    expect(view.names()).not.toContain("Ctrl+Backquote");
    expect(view.names()).not.toContain("Ctrl+Shift+Backquote");
  });

  it("claims a scoped shortcut for a subscribed view only while its scope is visible", () => {
    const shortcuts = attachGpuiShortcuts(false);
    onTestFinished(shortcuts.dispose);
    shortcuts.bindInScope("inbox/list", "Alt+J");
    const view = watchClaims();
    onTestFinished(view.unsubscribe);
    expect(view.names()).not.toContain("Alt+KeyJ");

    const list = shortcuts.scopes.activate("inbox/list");
    onTestFinished(list.release);
    expect(view.names()).toContain("Alt+KeyJ");

    const dialog = shortcuts.scopes.activate("inbox/dialog", { covers: true });
    onTestFinished(dialog.release);
    expect(view.names()).not.toContain("Alt+KeyJ");

    dialog.release();
    expect(view.names()).toContain("Alt+KeyJ");

    list.release();
    expect(view.names()).not.toContain("Alt+KeyJ");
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
      onCommit: (target) => committed.push(idOf(target)),
    });
    const detach = createHardwareKeyboardSource(gpuiKeySource).attach({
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
      current: { serverId: "host-a", workspaceId: "a" },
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
