import { describe, expect, it } from "vitest";
import { createTerminalAutofocus } from "./terminal-autofocus.gpui";

function createApp() {
  const listeners = new Set<() => void>();
  let frames: Array<() => void> = [];
  const state = {
    overlayOpen: false,
    editorFocused: false,
    focusRequests: 0,
    focusTerminal: () => {
      state.focusRequests += 1;
    },
    changeOverlays() {
      for (const listener of listeners) listener();
    },
    runFrame() {
      const due = frames;
      frames = [];
      for (const run of due) run();
    },
    get watchers() {
      return listeners.size;
    },
  };
  const requestTerminalAutofocus = createTerminalAutofocus({
    hasFocusManagingOverlay: () => state.overlayOpen,
    isEditorFocused: () => state.editorFocused,
    subscribeOverlays: (changed) => {
      listeners.add(changed);
      return () => listeners.delete(changed);
    },
    nextFrame: (run) => {
      frames.push(run);
      return () => {
        frames = frames.filter((pending) => pending !== run);
      };
    },
  });
  return Object.assign(state, { requestTerminalAutofocus });
}

describe("GPUI terminal autofocus", () => {
  it("takes focus at once when nothing else owns it", () => {
    const app = createApp();

    expect(app.requestTerminalAutofocus(app.focusTerminal)).toBeUndefined();
    expect(app.focusRequests).toBe(1);
    expect(app.watchers).toBe(0);
  });

  it("leaves a focused composer alone without subscribing to overlays", () => {
    const app = createApp();
    app.editorFocused = true;

    const cancel = app.requestTerminalAutofocus(app.focusTerminal);

    expect(cancel).toBeUndefined();
    expect(app.watchers).toBe(0);
    app.changeOverlays();
    app.runFrame();
    expect(app.focusRequests).toBe(0);
  });

  it("waits for a dialog to close and give focus back", () => {
    const app = createApp();
    app.overlayOpen = true;
    app.requestTerminalAutofocus(app.focusTerminal);
    expect(app.focusRequests).toBe(0);

    app.overlayOpen = false;
    app.changeOverlays();
    expect(app.focusRequests).toBe(0);
    app.runFrame();

    expect(app.focusRequests).toBe(1);
    expect(app.watchers).toBe(0);
  });

  it("stops retrying once focus-managing overlays close and focus returns to an editor", () => {
    const app = createApp();
    app.overlayOpen = true;
    app.requestTerminalAutofocus(app.focusTerminal);

    app.overlayOpen = false;
    app.editorFocused = true;
    app.changeOverlays();
    app.runFrame();

    expect(app.focusRequests).toBe(0);
    expect(app.watchers).toBe(0);

    app.editorFocused = false;
    app.changeOverlays();
    app.runFrame();
    expect(app.focusRequests).toBe(0);
  });

  it("keeps waiting while a focus-managing overlay stays open", () => {
    const app = createApp();
    app.overlayOpen = true;
    app.requestTerminalAutofocus(app.focusTerminal);

    app.changeOverlays();
    app.runFrame();
    expect(app.focusRequests).toBe(0);
    expect(app.watchers).toBe(1);

    app.overlayOpen = false;
    app.changeOverlays();
    app.runFrame();
    expect(app.focusRequests).toBe(1);
    expect(app.watchers).toBe(0);
  });

  it("stops waiting when cancelled", () => {
    const app = createApp();
    app.overlayOpen = true;
    const cancel = app.requestTerminalAutofocus(app.focusTerminal);

    app.overlayOpen = false;
    app.changeOverlays();
    cancel?.();
    app.runFrame();

    expect(app.focusRequests).toBe(0);
    expect(app.watchers).toBe(0);
  });
});
