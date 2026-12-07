import { describe, expect, it } from "vitest";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import { createKeyboardPipeline } from "./internal/pipeline";
import { createOverlayRegistry } from "./internal/overlays";
describe("DOM source adapter", () => {
  it("keeps desktop pane navigation working after the composer takes focus", async () => {
    const { attachDomKeyboardSource } = await import("./internal/sources/dom.web");
    const core = createRecordingCoreRegistries();
    const root = document.createElement("div");
    root.dataset.testid = "message-input-root";
    const input = document.createElement("textarea");
    root.append(input);
    document.body.append(root);
    input.focus();
    const pipeline = createKeyboardPipeline({
      getContext: () => ({ isMac: true, usesDesktopBindings: true, commandCenterOpen: false }),
      keybindings: core.keybindings,
      isCapturing: () => false,
      overlays: createOverlayRegistry(),
    });
    const detach = attachDomKeyboardSource({
      keyDown: pipeline.keyDown,
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });
    try {
      for (const direction of ["Right", "Left", "Down", "Up", "Right", "Left"]) {
        const key = `Arrow${direction}`;
        const press = (modifiers: KeyboardEventInit) => {
          const event = new KeyboardEvent("keydown", {
            key,
            code: key,
            metaKey: true,
            bubbles: true,
            cancelable: true,
            ...modifiers,
          });
          input.dispatchEvent(event);
          return event;
        };
        expect(press({ altKey: true }).defaultPrevented).toBe(true);
        expect(core.ranIds().at(-1)).toBe(`paseo/workspace.pane.focus.${direction.toLowerCase()}`);
        const count = core.ran.length;
        expect(press({ shiftKey: true }).defaultPrevented).toBe(false);
        expect(core.ran).toHaveLength(count);
        expect(document.activeElement).toBe(input);
      }
    } finally {
      detach();
      root.remove();
      pipeline.dispose();
      core.keybindings.dispose();
    }
  });

  it("runs DOM input through the same resolver, preserving cancellation and cleanup", async () => {
    const { attachDomKeyboardSource } = await import("./internal/sources/dom.web");
    const core = createRecordingCoreRegistries({ "command-center-toggle-cmd-k-mac": "Cmd+J" });
    const input = document.createElement("textarea");
    input.dataset.testid = "message-input";
    document.body.append(input);
    input.focus();
    const pipeline = createKeyboardPipeline({
      getContext: () => ({ isMac: true, usesDesktopBindings: false, commandCenterOpen: false }),
      keybindings: core.keybindings,
      isCapturing: () => false,
      overlays: createOverlayRegistry(),
    });
    const detach = attachDomKeyboardSource({
      keyDown: pipeline.keyDown,
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });
    const event = new KeyboardEvent("keydown", {
      key: "j",
      code: "KeyJ",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(event);
    expect(core.ranIds()).toEqual(["paseo/command-center.toggle"]);
    expect(event.defaultPrevented).toBe(true);
    detach();
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true }),
    );
    expect(core.ranIds()).toHaveLength(1);
    input.remove();
    pipeline.dispose();
  });
});
