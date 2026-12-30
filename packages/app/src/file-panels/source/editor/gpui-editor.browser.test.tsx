import { act, useImperativeHandle, useLayoutEffect } from "react";
import { darkHighlightColors } from "@getpaseo/highlight/themes";
import { render } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { describe, expect, it, vi } from "vitest";
import { RetainedPanel } from "@/components/retained-panel";
import { en } from "@/i18n/resources/en";
import type { ClaimedShortcut, HardwareKeyboardEvent } from "@/keyboard";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { FileHandle } from "../../file/handle";
import { InMemoryFileSession } from "../../file/testing";
import type { EditorVisualTheme } from "./contract";
import {
  createGpuiFileEditorView,
  type GpuiCodeEditorSurfaceHandle,
  type GpuiCodeEditorSurfaceProps,
} from "./gpui-editor";
import { FileEditorModel } from "./model";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const THEME: EditorVisualTheme = {
  colorScheme: "dark",
  background: "#111111",
  foreground: "#eeeeee",
  cursor: "#ffffff",
  foregroundMuted: "#888888",
  border: "#333333",
  selection: "#444444",
  monoFont: "monospace",
  codeFontSize: 13,
  syntax: darkHighlightColors,
};

const noop = () => {};
const NOTES_LOCATION = { path: "notes.md" } as const;
const UNKNOWN_LOCATION = { path: "data.unknownext" } as const;
const FILE_LOCATION = { path: "file.ts" } as const;
const FOCUS_LOCATION = { path: "focus.ts" } as const;
const JUMP_LOCATION_FIRST = { path: "jump.ts", lineStart: 2, lineEnd: 4 } as const;
const JUMP_LOCATION_SECOND = { path: "jump.ts", lineStart: 5 } as const;
const FIND_LOCATION = { path: "find.ts" } as const;

async function createTestI18n() {
  const instance = createInstance();
  await instance.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  return instance;
}

function createHarness(options: { isMac?: boolean; overlayActive?: boolean } = {}) {
  const commands: unknown[][] = [];
  const keyListeners = new Set<(event: HardwareKeyboardEvent) => void>();
  const claimedListeners = new Set<(shortcuts: readonly ClaimedShortcut[]) => void>();
  let claimed: readonly ClaimedShortcut[] = [];
  let surfaceProps: GpuiCodeEditorSurfaceProps | null = null;
  let focusSurfaceCount = 0;
  let focusedTextInputCount = 0;
  const focusSurfaceHistory: Array<{ surface: string; active: boolean }> = [];
  let overlayActive = options.overlayActive ?? false;
  const isMac = options.isMac ?? false;

  const handle: GpuiCodeEditorSurfaceHandle = {
    setContent: (text, contentRevision) => commands.push(["setContent", text, contentRevision]),
    reveal: (lineStart, lineEnd) => commands.push(["reveal", lineStart, lineEnd]),
    search: (query, step) => commands.push(["search", query, step]),
    replace: (replacement, all) => commands.push(["replace", replacement, all]),
    clearSearch: () => commands.push(["clearSearch"]),
    focus: () => commands.push(["focus"]),
    setFindWidgetSize: (width, height) => commands.push(["setFindWidgetSize", width, height]),
  };

  function Surface(props: GpuiCodeEditorSurfaceProps) {
    useLayoutEffect(() => {
      surfaceProps = props;
      return () => {
        surfaceProps = null;
      };
    });
    useImperativeHandle(props.ref, () => handle, []);
    return null;
  }

  const EditorView = createGpuiFileEditorView({
    Surface,
    subscribeHardwareKeyboard: (listener) => {
      keyListeners.add(listener);
      return () => void keyListeners.delete(listener);
    },
    subscribeHardwareKeyboardClaimedShortcuts: (listener) => {
      claimedListeners.add(listener);
      listener(claimed);
      return () => void claimedListeners.delete(listener);
    },
    hasActiveOverlay: () => overlayActive,
    useKeyboardFocusSurface: (surface, focused) => {
      useLayoutEffect(() => {
        if (!focused) return;
        focusSurfaceCount += 1;
        focusSurfaceHistory.push({ surface, active: true });
        return () => {
          focusSurfaceCount -= 1;
          focusSurfaceHistory.push({ surface, active: false });
        };
      }, [surface, focused]);
    },
    registerFocusedTextInput: () => {
      focusedTextInputCount += 1;
      return () => {
        focusedTextInputCount -= 1;
      };
    },
    getShortcutOs: () => (isMac ? "mac" : "non-mac"),
  });

  function emitKey(partial: Partial<HardwareKeyboardEvent>) {
    const event: HardwareKeyboardEvent = {
      key: "",
      code: "",
      repeat: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      phase: "down",
      ...partial,
    };
    act(() => {
      for (const listener of keyListeners) listener(event);
    });
  }

  function setClaimed(next: readonly ClaimedShortcut[]) {
    claimed = next;
    act(() => {
      for (const listener of claimedListeners) listener(next);
    });
  }

  function setOverlayActive(next: boolean) {
    overlayActive = next;
  }

  function renderEditor(props: {
    i18n: Awaited<ReturnType<typeof createTestI18n>>;
    model: FileEditorModel;
    filename: string;
    location: { path: string; lineStart?: number; lineEnd?: number };
    navigationRevision?: number;
    vimEnabled?: boolean;
    active?: boolean;
    paneFocused?: boolean;
    onCursorChange?: (position: { line: number; column: number }) => void;
    onVimModeChange?: (mode: string | null) => void;
    onReady?: () => void;
  }) {
    const focusValue = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: props.paneFocused ?? true,
    });
    return (
      <I18nextProvider i18n={props.i18n}>
        <PaneFocusProvider value={focusValue}>
          <RetainedPanel active={props.active ?? true}>
            <EditorView
              model={props.model}
              filename={props.filename}
              location={props.location}
              navigationRevision={props.navigationRevision ?? 0}
              vimEnabled={props.vimEnabled ?? false}
              theme={THEME}
              onCursorChange={props.onCursorChange ?? noop}
              onVimModeChange={props.onVimModeChange ?? noop}
              onReady={props.onReady ?? noop}
            />
          </RetainedPanel>
        </PaneFocusProvider>
      </I18nextProvider>
    );
  }

  return {
    EditorView,
    renderEditor,
    commands,
    getSurfaceProps: () => surfaceProps,
    getFocusSurfaceCount: () => focusSurfaceCount,
    getFocusedTextInputCount: () => focusedTextInputCount,
    focusSurfaceHistory,
    emitKey,
    setClaimed,
    setOverlayActive,
  };
}

async function openModel(filename: string, content: string) {
  const session = new InMemoryFileSession();
  session.put(filename, content);
  const handle = new FileHandle(session, { cwd: "/repo", path: filename }, `/repo/${filename}`);
  handle.setObserving(true);
  const model = new FileEditorModel({ file: handle.file });
  model.open();
  await vi.waitFor(() => {
    expect(model.getSnapshot().status).toBe("clean");
  });
  return { session, handle, model };
}

describe("GPUI FileEditorView", () => {
  it("passes initial props, canonical language, softWrap, appearance, and merged appShortcuts", async () => {
    const i18n = await createTestI18n();
    const { handle, model } = await openModel("notes.md", "hello\r\nworld\r\n");
    const harness = createHarness({ isMac: true });
    harness.setClaimed([{ code: "KeyK", shift: false, alt: false, meta: true }]);
    const onReady = vi.fn();

    const view = render(
      harness.renderEditor({
        i18n,
        model,
        filename: "notes.md",
        location: NOTES_LOCATION,
        vimEnabled: true,
        onReady,
      }),
    );

    try {
      const props = harness.getSurfaceProps();
      expect(props).not.toBeNull();
      expect(props?.presented).toBe(true);
      expect(props?.initialContent).toBe("hello\r\nworld\r\n");
      expect(props?.initialContentRevision).toBe(1);
      expect(props?.lineSeparator).toBe("\r\n");
      expect(props?.language).toBe("markdown");
      expect(props?.softWrap).toBe(true);
      expect(props?.vimEnabled).toBe(true);
      expect(JSON.parse(props!.appearance)).toEqual(THEME);
      expect(props?.appShortcuts).toEqual([
        { code: "KeyF", shift: false, alt: false, ctrl: false, meta: true },
        { code: "KeyS", shift: false, alt: false, ctrl: false, meta: true },
        { code: "KeyK", shift: false, alt: false, ctrl: false, meta: true },
      ]);

      // Unknown extension passes "" and softWrap: false.
      view.rerender(
        harness.renderEditor({
          i18n,
          model,
          filename: "data.unknownext",
          location: UNKNOWN_LOCATION,
          onReady,
        }),
      );

      expect(harness.getSurfaceProps()?.language).toBe("");
      expect(harness.getSurfaceProps()?.softWrap).toBe(false);
    } finally {
      view.unmount();
      model.dispose({ flush: false });
      handle.dispose();
    }
  });

  it("enforces contentRevision ordering edge and avoids echoing local edits to setContent", async () => {
    const i18n = await createTestI18n();
    const { session, handle, model } = await openModel("file.ts", "v1\n");
    const harness = createHarness();
    const onReady = vi.fn();

    const view = render(
      harness.renderEditor({
        i18n,
        model,
        filename: "file.ts",
        location: FILE_LOCATION,
        onReady,
      }),
    );

    try {
      act(() => {
        harness.getSurfaceProps()?.onEditorReady();
      });
      expect(onReady).toHaveBeenCalledTimes(1);

      // Local edit at matching revision updates model without calling setContent.
      act(() => {
        harness.getSurfaceProps()?.onEditorChange({ text: "local\n", contentRevision: 1 });
      });
      expect(model.getSnapshot().content).toBe("local\n");
      expect(model.getSnapshot().contentRevision).toBe(1);
      expect(harness.commands).toEqual([]);

      // Reload from disk advances contentRevision to 2 and pushes setContent.
      await act(async () => {
        session.put("file.ts", "disk-v2\n");
        await model.reload();
      });
      expect(model.getSnapshot().contentRevision).toBe(2);
      expect(harness.commands).toEqual([["setContent", "disk-v2\n", 2]]);
      // initialContent stays frozen to the mount value.
      expect(harness.getSurfaceProps()?.initialContent).toBe("v1\n");
      expect(harness.getSurfaceProps()?.initialContentRevision).toBe(1);

      // Stale edit from revision 1 is ignored.
      act(() => {
        harness.getSurfaceProps()?.onEditorChange({ text: "stale-key\n", contentRevision: 1 });
      });
      expect(model.getSnapshot().content).toBe("disk-v2\n");
    } finally {
      view.unmount();
      model.dispose({ flush: false });
      handle.dispose();
    }
  });

  it("defers reveal and pending reload until onEditorReady, then reveals on navigationRevision changes", async () => {
    const i18n = await createTestI18n();
    const { session, handle, model } = await openModel("jump.ts", "1\n2\n3\n4\n5\n");
    const harness = createHarness();
    const onReady = vi.fn();

    const renderView = (
      location: typeof JUMP_LOCATION_FIRST | typeof JUMP_LOCATION_SECOND,
      navRev: number,
    ) =>
      harness.renderEditor({
        i18n,
        model,
        filename: "jump.ts",
        location,
        navigationRevision: navRev,
        onReady,
      });

    const view = render(renderView(JUMP_LOCATION_FIRST, 0));

    try {
      // Nothing sent before native surface signals ready.
      expect(harness.commands).toEqual([]);

      // External reload arriving before ready is flushed right after ready.
      await act(async () => {
        session.put("jump.ts", "a\nb\nc\nd\ne\n");
        await model.reload();
      });
      expect(harness.commands).toEqual([]);

      act(() => {
        harness.getSurfaceProps()?.onEditorReady();
      });
      expect(harness.commands).toEqual([
        ["setContent", "a\nb\nc\nd\ne\n", 2],
        ["reveal", 2, 4],
      ]);

      harness.commands.length = 0;
      view.rerender(renderView(JUMP_LOCATION_SECOND, 1));
      expect(harness.commands).toEqual([["reveal", 5, 5]]);
    } finally {
      view.unmount();
      model.dispose({ flush: false });
      handle.dispose();
    }
  });

  it("forwards cursor and manages editable focus surface and focused text input across focus, blur, hide, and unmount", async () => {
    const i18n = await createTestI18n();
    const { handle, model } = await openModel("focus.ts", "hello\n");
    const harness = createHarness();
    const onCursorChange = vi.fn();

    const renderView = (active: boolean) =>
      harness.renderEditor({
        i18n,
        model,
        filename: "focus.ts",
        location: FOCUS_LOCATION,
        active,
        onCursorChange,
      });

    const view = render(renderView(true));

    try {
      act(() => {
        harness.getSurfaceProps()?.onEditorCursor({ line: 3, column: 7 });
      });
      expect(onCursorChange).toHaveBeenCalledWith({ line: 3, column: 7 });

      expect(harness.getFocusSurfaceCount()).toBe(0);
      expect(harness.getFocusedTextInputCount()).toBe(0);

      // Focus registers both.
      act(() => {
        harness.getSurfaceProps()?.onEditorFocusChange({ focused: true });
      });
      expect(harness.getFocusSurfaceCount()).toBe(1);
      expect(harness.getFocusedTextInputCount()).toBe(1);
      expect(harness.focusSurfaceHistory[0]).toEqual({ surface: "editable", active: true });

      // Hiding releases both immediately even before native async blur arrives.
      view.rerender(renderView(false));
      expect(harness.getSurfaceProps()?.presented).toBe(false);
      expect(harness.getFocusSurfaceCount()).toBe(0);
      expect(harness.getFocusedTextInputCount()).toBe(0);

      // Showing again does not falsely re-claim focus.
      view.rerender(renderView(true));
      expect(harness.getFocusSurfaceCount()).toBe(0);
      expect(harness.getFocusedTextInputCount()).toBe(0);

      // Re-focus then blur releases both.
      act(() => {
        harness.getSurfaceProps()?.onEditorFocusChange({ focused: true });
      });
      expect(harness.getFocusSurfaceCount()).toBe(1);
      expect(harness.getFocusedTextInputCount()).toBe(1);

      act(() => {
        harness.getSurfaceProps()?.onEditorFocusChange({ focused: false });
      });
      expect(harness.getFocusSurfaceCount()).toBe(0);
      expect(harness.getFocusedTextInputCount()).toBe(0);

      // Re-focus then unmount releases both.
      act(() => {
        harness.getSurfaceProps()?.onEditorFocusChange({ focused: true });
      });
      expect(harness.getFocusSurfaceCount()).toBe(1);
      expect(harness.getFocusedTextInputCount()).toBe(1);
    } finally {
      view.unmount();
      model.dispose({ flush: false });
      handle.dispose();
    }

    expect(harness.getFocusSurfaceCount()).toBe(0);
    expect(harness.getFocusedTextInputCount()).toBe(0);
  });

  it("handles Ctrl+S save gating and Ctrl+F Find/Replace/obstruction/Escape focus return", async () => {
    const i18n = await createTestI18n();
    const { handle, model } = await openModel("find.ts", "alpha\nbeta\nalpha\n");
    const saveSpy = vi.spyOn(model, "save");
    const harness = createHarness({ isMac: false });

    const renderView = (active: boolean, paneFocused = true) =>
      harness.renderEditor({
        i18n,
        model,
        filename: "find.ts",
        location: FIND_LOCATION,
        active,
        paneFocused,
      });

    const view = render(renderView(true));

    try {
      act(() => {
        harness.getSurfaceProps()?.onEditorReady();
      });

      // Ctrl+S calls model.save() when active and no overlay is open.
      harness.emitKey({ key: "s", code: "KeyS", ctrlKey: true });
      expect(saveSpy).toHaveBeenCalledTimes(1);

      // Blocked when overlay is active.
      harness.setOverlayActive(true);
      harness.emitKey({ key: "s", code: "KeyS", ctrlKey: true });
      expect(saveSpy).toHaveBeenCalledTimes(1);
      harness.setOverlayActive(false);

      // Blocked when pane is not interactive or panel is hidden.
      view.rerender(renderView(false));
      harness.emitKey({ key: "s", code: "KeyS", ctrlKey: true });
      expect(saveSpy).toHaveBeenCalledTimes(1);

      view.rerender(renderView(true, false));
      harness.emitKey({ key: "s", code: "KeyS", ctrlKey: true });
      expect(saveSpy).toHaveBeenCalledTimes(1);

      view.rerender(renderView(true, true));
      harness.emitKey({ key: "s", code: "KeyS", ctrlKey: true });
      expect(saveSpy).toHaveBeenCalledTimes(2);

      // Wait: Ctrl+F uses the shared PaneFind shortcut hook (document listener in browser tests).
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
        );
      });

      const queryInput = (await view.findByLabelText("Find in pane")) as HTMLInputElement;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(queryInput, "alpha");
        queryInput.dispatchEvent(new Event("input", { bubbles: true }));
      });

      expect(harness.commands).toContainEqual(["search", "alpha", "current"]);

      // Native search result with obstruction flips status and placement to bottom.
      let overlayEl: HTMLElement | null = view.getByLabelText("Find in pane");
      while (overlayEl && getComputedStyle(overlayEl).position !== "absolute") {
        overlayEl = overlayEl.parentElement;
      }
      expect(overlayEl).toBeTruthy();
      const topBeforeFlip = getComputedStyle(overlayEl!).top;
      const bottomBeforeFlip = getComputedStyle(overlayEl!).bottom;

      act(() => {
        harness.getSurfaceProps()?.onEditorSearchResult({
          query: "alpha",
          index: 1,
          count: 2,
          matchCoversTopRight: true,
        });
      });
      await vi.waitFor(() => expect(view.getByRole("status").textContent).toBe("2 of 2"));
      expect(getComputedStyle(overlayEl!).bottom).not.toBe(bottomBeforeFlip);
      expect(getComputedStyle(overlayEl!).top).not.toBe(topBeforeFlip);

      // Find widget layout reports its dimensions to native for obstruction checks.
      const hasWidgetSizeCommand = () =>
        harness.commands.some((entry) => entry[0] === "setFindWidgetSize");
      await vi.waitFor(() => expect(hasWidgetSizeCommand()).toBe(true));

      // Expand replace and trigger Replace & Replace All.
      act(() => {
        view.getByLabelText("Toggle replace").click();
      });
      const replaceInput = (await view.findByLabelText("Replace with")) as HTMLInputElement;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(replaceInput, "gamma");
        replaceInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      act(() => {
        view.getByText("Replace").click();
        view.getByText("Replace all").click();
      });
      expect(harness.commands).toContainEqual(["replace", "gamma", false]);
      expect(harness.commands).toContainEqual(["replace", "gamma", true]);

      // Escape closes Find, clears search, and returns focus to native editor.
      act(() => {
        queryInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() => expect(view.queryByLabelText("Find in pane")).toBeNull());
      expect(harness.commands.slice(-2)).toEqual([["clearSearch"], ["focus"]]);
    } finally {
      view.unmount();
      model.dispose({ flush: false });
      handle.dispose();
    }
  });

  it("forwards vimEnabled, normalizes Vim mode events, saves on onEditorSave, and clears mode when disabled", async () => {
    const i18n = await createTestI18n();
    const { handle, model } = await openModel("vim.ts", "const x = 1;\n");
    const saveSpy = vi.spyOn(model, "save");
    const onVimModeChange = vi.fn<(mode: string | null) => void>();
    const harness = createHarness();

    const renderView = (vimEnabled: boolean) =>
      harness.renderEditor({
        i18n,
        model,
        filename: "vim.ts",
        location: FILE_LOCATION,
        vimEnabled,
        onVimModeChange,
      });

    const view = render(renderView(false));

    try {
      expect(harness.getSurfaceProps()?.vimEnabled).toBe(false);

      view.rerender(renderView(true));
      expect(harness.getSurfaceProps()?.vimEnabled).toBe(true);

      onVimModeChange.mockClear();
      for (const [nativeMode, expected] of [
        ["NORMAL", "NORMAL"],
        ["INSERT", "INSERT"],
        ["VISUAL", "VISUAL"],
        ["VISUAL LINE", "VISUAL LINE"],
        ["VISUAL BLOCK", "VISUAL BLOCK"],
        ["REPLACE", "REPLACE"],
        ["", null],
      ] as const) {
        act(() => {
          harness.getSurfaceProps()?.onEditorVimMode({ mode: nativeMode });
        });
        expect(onVimModeChange).toHaveBeenLastCalledWith(expected);
      }

      act(() => {
        harness.getSurfaceProps()?.onEditorSave();
      });
      expect(saveSpy).toHaveBeenCalledTimes(1);

      act(() => {
        harness.getSurfaceProps()?.onEditorVimMode({ mode: "INSERT" });
      });
      expect(onVimModeChange).toHaveBeenLastCalledWith("INSERT");

      onVimModeChange.mockClear();
      view.rerender(renderView(false));
      expect(harness.getSurfaceProps()?.vimEnabled).toBe(false);
      expect(onVimModeChange).toHaveBeenCalledWith(null);
    } finally {
      view.unmount();
      model.dispose({ flush: false });
      handle.dispose();
    }
  });
});
