import { act } from "react";
import { darkHighlightColors } from "@getpaseo/highlight/themes";
import { render } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { RetainedPanel } from "@/components/retained-panel";
import { en } from "@/i18n/resources/en";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { FileHandle } from "../../file/handle";
import { InMemoryFileSession } from "../../file/testing";
import type { EditorVisualTheme } from "../editor/contract";
import { FileEditorModel } from "../editor/model";
import { FileEditorView } from "../editor/view.web";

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

const CONTAINER_STYLE = { width: 600, height: 400, display: "flex" } as const;
const LOCATION = { path: "example.ts" } as const;
const noop = () => {};

async function createTestI18n() {
  const instance = createInstance();
  await instance.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  return instance;
}

function findKeyEvent(): KeyboardEventInit {
  const isMac = getShortcutOs() === "mac";
  return {
    key: "f",
    code: "KeyF",
    metaKey: isMac,
    ctrlKey: !isMac,
    bubbles: true,
    cancelable: true,
  };
}

describe("web FileFind overlay in FileEditorView", () => {
  it("opens on Cmd/Ctrl+F, navigates, replaces, closes on Escape, and returns typing to the editor", async () => {
    const i18n = await createTestI18n();
    const session = new InMemoryFileSession();
    session.put("example.ts", "alpha\nbeta\nalpha\n");
    const handle = new FileHandle(
      session,
      { cwd: "/repo", path: "example.ts" },
      "/repo/example.ts",
    );
    const model = new FileEditorModel({ file: handle.file });
    model.open();
    await vi.waitFor(() => {
      expect(model.getSnapshot().status).toBe("clean");
    });

    const onReady = vi.fn();
    const focusValue = createPaneFocusContextValue({
      isWorkspaceFocused: true,
      isPaneFocused: true,
    });
    const view = render(
      <I18nextProvider i18n={i18n}>
        <PaneFocusProvider value={focusValue}>
          <RetainedPanel active>
            <div style={CONTAINER_STYLE}>
              <FileEditorView
                model={model}
                filename="example.ts"
                location={LOCATION}
                navigationRevision={0}
                vimEnabled={false}
                theme={THEME}
                onCursorChange={noop}
                onVimModeChange={noop}
                onReady={onReady}
              />
            </div>
          </RetainedPanel>
        </PaneFocusProvider>
      </I18nextProvider>,
    );

    try {
      await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));

      // Trigger Find shortcut from outside the editor (document listener).
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", findKeyEvent()));
      });

      const queryInput = (await view.findByLabelText("Find in pane")) as HTMLInputElement;
      await vi.waitFor(() => expect(document.activeElement).toBe(queryInput));

      // Type query and check match count.
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(queryInput, "alpha");
        queryInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await vi.waitFor(() => expect(view.getByRole("status").textContent).toBe("1 of 2"));

      // Navigate to the second match.
      const nextButton = view.getByLabelText("Next match");
      act(() => {
        nextButton.click();
      });
      await vi.waitFor(() => expect(view.getByRole("status").textContent).toBe("2 of 2"));

      // Expand Replace, fill replacement, and replace the active match.
      act(() => {
        view.getByLabelText("Toggle replace").click();
      });
      const replaceInput = (await view.findByLabelText("Replace with")) as HTMLInputElement;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(replaceInput, "gamma");
        replaceInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await vi.waitFor(() => expect(replaceInput.value).toBe("gamma"));

      act(() => {
        view.getByText("Replace").click();
      });
      await vi.waitFor(() => {
        expect(model.getSnapshot().content).toBe("alpha\nbeta\ngamma\n");
      });

      // Focus a child button inside PaneFind and press Escape — bubbles to widget.
      nextButton.focus();
      expect(document.activeElement).toBe(nextButton);
      act(() => {
        nextButton.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await vi.waitFor(() => expect(view.queryByLabelText("Find in pane")).toBeNull());

      // Focus returns to CodeMirror's content element and real typing updates the model.
      const cmContent = view.container.querySelector(".cm-content") as HTMLElement;
      expect(document.activeElement).toBe(cmContent);
      await userEvent.keyboard("!");
      await vi.waitFor(() => {
        expect(model.getSnapshot().content).toContain("!");
      });
    } finally {
      view.unmount();
      model.dispose({ flush: false });
      handle.dispose();
    }
  });
});
