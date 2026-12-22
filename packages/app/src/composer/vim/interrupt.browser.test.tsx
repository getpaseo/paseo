import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runComposerKeyboardAction } from "@/composer";
import type { MessageInputRef } from "@/composer/input/input";
import {
  runMessageInputKeyboardAction,
  type MessageInputKeyboardActionKind,
} from "@/composer/input/state";
import {
  ComposerKeyboardScopeProvider,
  useComposerKeyboardActions,
} from "@/composer/keyboard-scope";
import { CoreRegistriesProvider, createRecordingCoreRegistries } from "@/core-actions/testing";
import { createOverlayRegistry } from "@/keyboard/internal/overlays";
import { createKeyboardPipeline } from "@/keyboard/internal/pipeline";
import { attachDomKeyboardSource } from "@/keyboard/internal/sources/dom.web";
import type { ShortcutOverrides } from "@/keyboard/shortcut-override-store";
import {
  PromptEditor,
  type PromptEditorHandle,
  type PromptModalEditing,
  type PromptEditorProps,
  type PromptKeyEvent,
} from "@/rich-text";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { createComposerVim } from "./host.web";
import type { ComposerVimController, ComposerVimEditor } from "./types";
import { modalEditingFor } from "./use-composer-vim";

// The composer's answer to the Escape binding, which the interrupt action runs before the editor
// sees the key. Vim takes that Escape only while it switches modes and the composer has focus.

/** A dispatch from a button or the Command Center, which carries no key. */
const interrupt = { actionId: "paseo/agent.interrupt", owner: null } as const satisfies Invocation;
/** What the keyboard adds: the key that fired the binding. */
const escape = { ...interrupt, key: "Escape" } as const;

type Invocation = Parameters<typeof runComposerKeyboardAction>[0];

function setup(input: { focused: boolean; dictating: boolean }, takesEscape: boolean) {
  const handleCancelAgent = vi.fn();
  const cancelDictation = vi.fn(() => input.dictating);
  const messageInputRef = {
    current: {
      isFocused: () => input.focused,
      runKeyboardAction: cancelDictation,
    } as unknown as MessageInputRef,
  };
  const composerVim = { consumesEscape: () => takesEscape } as unknown as ComposerVimController;
  const run = (invocation: Invocation = escape, vim: ComposerVimController | null = composerVim) =>
    runComposerKeyboardAction(invocation, {
      messageInputRef,
      isAgentRunning: true,
      isConnected: true,
      handleCancelAgent,
      focusMessageInputForKeyboardAction: () => {},
      composerVim: vim,
    });
  return { handleCancelAgent, cancelDictation, run };
}

describe("Escape in a composer with vim", () => {
  it("leaves Insert mode instead of interrupting while the composer has focus", () => {
    const { handleCancelAgent, run } = setup({ focused: true, dictating: false }, true);
    expect(run()).toBeUndefined();
    expect(handleCancelAgent).not.toHaveBeenCalled();
  });

  it("interrupts from Insert mode on the key the user rebound interrupt to", () => {
    // Only Escape is vim's; another key bound to the action is the interrupt in every mode.
    const { handleCancelAgent, run } = setup({ focused: true, dictating: false }, true);
    run({ ...interrupt, key: "F8" });
    expect(handleCancelAgent).toHaveBeenCalledOnce();
  });

  it("interrupts from Insert mode on Escape with a modifier, which vim does not take", () => {
    const { handleCancelAgent, run } = setup({ focused: true, dictating: false }, true);
    run({ ...interrupt, key: "Escape", modifiers: ["shift"] });
    expect(handleCancelAgent).toHaveBeenCalledOnce();
  });

  it("interrupts from Insert mode when dispatched without a key, as a button does", () => {
    const { handleCancelAgent, run } = setup({ focused: true, dictating: false }, true);
    run(interrupt);
    expect(handleCancelAgent).toHaveBeenCalledOnce();
  });

  it("interrupts from Normal mode, where vim takes no Escape", () => {
    const { handleCancelAgent, run } = setup({ focused: true, dictating: false }, false);
    run();
    expect(handleCancelAgent).toHaveBeenCalledOnce();
  });

  it("interrupts when focus is outside the composer, whatever the mode", () => {
    const { handleCancelAgent, run } = setup({ focused: false, dictating: false }, true);
    run();
    expect(handleCancelAgent).toHaveBeenCalledOnce();
  });

  it("cancels dictation before vim sees the Escape", () => {
    const { handleCancelAgent, cancelDictation, run } = setup(
      { focused: true, dictating: true },
      true,
    );
    expect(run()).toBeUndefined();
    expect(cancelDictation).toHaveBeenCalledOnce();
    expect(handleCancelAgent).not.toHaveBeenCalled();
  });

  it("interrupts as before without vim", () => {
    const { handleCancelAgent, run } = setup({ focused: true, dictating: false }, true);
    run(escape, null);
    expect(handleCancelAgent).toHaveBeenCalledOnce();
  });
});

// The same contract end to end: a real key press through the app's keybinding registry and the
// composer's registration, into the real editor and the real vim layer over it.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const APPEARANCE: PromptEditorProps["appearance"] = {
  fontFamily: "monospace",
  fontSize: 16,
  lineHeight: 20,
  textColor: "#111111",
  placeholderColor: "#888888",
  caretColor: "#111111",
  selectionColor: "#bbddff",
  blockCursorColor: "#ff9696",
};

type ComposerArgs = Parameters<typeof runComposerKeyboardAction>[1];

let root: Root | null = null;
let detach: () => void = () => {};
let vim: ComposerVimController | null = null;
let editorRef: React.RefObject<PromptEditorHandle | null> = { current: null };
let composerArgs: ComposerArgs | null = null;
let core: ReturnType<typeof createRecordingCoreRegistries> | null = null;

/** The composer's registration of its keyboard actions, as `Composer` mounts it. */
function ComposerKeys() {
  useComposerKeyboardActions(["paseo/agent.interrupt"], (invocation) => {
    if (composerArgs) runComposerKeyboardAction(invocation, composerArgs);
  });
  return null;
}

/** The editor as the composer's vim layer sees it, through the handle the composer wraps. */
function editorOver(getHandle: () => PromptEditorHandle | null): ComposerVimEditor {
  return {
    getSnapshot: () => getHandle()?.getSnapshot() ?? { text: "", selection: { start: 0, end: 0 } },
    replaceText: (value, selection) =>
      getHandle()?.replaceText(value, selection, { undoable: true }),
    setSelection: (selection) => getHandle()?.setSelection(selection),
    undo: () => getHandle()?.undo(),
    redo: () => getHandle()?.redo(),
    historyDepth: () => getHandle()?.historyDepth() ?? { undo: 0, redo: 0 },
  };
}

/** What the composer derives from the vim status for the editor, as `Composer` does. */
function modalEditing(): PromptModalEditing | undefined {
  return modalEditingFor(vim?.getStatus() ?? null);
}

const noop = () => {};
/** The composer offers each key to the vim layer before its own handling. */
function keyPress(event: PromptKeyEvent): boolean {
  return vim?.handleKey(event) ?? false;
}
/** The composer tells the vim layer about selections the user draws. */
function selectionChanged(): void {
  vim?.selectionChanged();
}

function renderEditor() {
  act(() => {
    root?.render(
      <CoreRegistriesProvider registries={core ?? undefined}>
        <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
          <ComposerKeys />
          {/* The composer's input root, from which the keyboard focus scope is read. */}
          <div data-testid="message-input-root">
            <PromptEditor
              ref={editorRef}
              initialText="draft"
              resetKey="draft"
              placeholder="Message the agent"
              accessibilityLabel="Message the agent"
              editable
              autoFocus
              minHeight={24}
              maxHeight={96}
              fullscreen={false}
              appearance={APPEARANCE}
              trailingInset={0}
              reserveEnter
              onChangeText={noop}
              onKeyPress={keyPress}
              onSelectionChange={selectionChanged}
              onFocus={noop}
              onBlur={noop}
              modalEditing={modalEditing()}
            />
          </div>
        </ComposerKeyboardScopeProvider>
      </CoreRegistriesProvider>,
    );
  });
}

describe("Escape through the keyboard pipeline, over the real editor", () => {
  afterEach(() => {
    detach();
    act(() => root?.unmount());
    vim?.dispose();
    vim = null;
    core = null;
    composerArgs = null;
    document.body.replaceChildren();
  });

  /**
   * Mounts the editor as the composer does, under its action registration, with the app's keyboard
   * pipeline over it: window keydowns, through the bindings, to the actions. `overrides` are the
   * user's rebinds. Resolves with the editor focused, in Insert mode, and the interrupt's spy.
   */
  async function mountComposerWithPipeline(
    overrides: ShortcutOverrides = {},
  ): Promise<ReturnType<typeof vi.fn>> {
    // Every action records what ran, as the app shell's handlers would; the composer's own
    // registration sits in its scope, where it runs first.
    core = createRecordingCoreRegistries(overrides);
    const handleCancelAgent = vi.fn();
    editorRef = createRef<PromptEditorHandle>();
    vim = createComposerVim(editorOver(() => editorRef.current));
    composerArgs = {
      messageInputRef: {
        current: {
          isFocused: () => editorRef.current?.isFocused() ?? false,
          runKeyboardAction: (action: MessageInputKeyboardActionKind) =>
            runMessageInputKeyboardAction(action, {
              discardEmptyResult: null,
              focusInput: () => editorRef.current?.focus(),
              isDictationRecording: () => false,
              markTranscriptForSend: noop,
              confirmDictation: noop,
              cancelDictation: noop,
              startDictation: noop,
              toggleRealtimeVoice: noop,
              isRealtimeVoiceActive: false,
              toggleRealtimeVoiceMute: noop,
            }),
        } as unknown as MessageInputRef,
      },
      isAgentRunning: true,
      isConnected: true,
      handleCancelAgent,
      focusMessageInputForKeyboardAction: noop,
      composerVim: vim,
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    renderEditor();
    // The composer re-renders the editor from the status whenever the status changes.
    vim.subscribe(() => renderEditor());
    const pipeline = createKeyboardPipeline({
      getContext: () => ({
        isMac: getShortcutOs() === "mac",
        usesDesktopBindings: false,
        commandCenterOpen: false,
      }),
      keybindings: core.keybindings,
      isCapturing: () => false,
      overlays: createOverlayRegistry(),
    });
    detach = attachDomKeyboardSource({
      keyDown: pipeline.keyDown,
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => core?.scopes.getActiveScopes() ?? [],
      subscribeScopes: (listener) => core?.scopes.subscribe(listener) ?? (() => {}),
    });
    await userEvent.click(document.querySelector(".ProseMirror") ?? document.body);
    await expect.poll(() => editorRef.current?.isFocused()).toBe(true);
    expect(vim?.getStatus().mode).toBe("insert");
    return handleCancelAgent;
  }

  it("leaves Insert mode without interrupting, then interrupts from Normal mode", async () => {
    const handleCancelAgent = await mountComposerWithPipeline();

    // Insert mode: the interrupt action reports the key handled, without taking it from the
    // editor, which hands it to vim.
    await userEvent.keyboard("{Escape}");
    expect(vim?.getStatus().mode).toBe("normal");
    expect(handleCancelAgent).not.toHaveBeenCalled();
    // No other handler ran: the composer's took the key.
    expect(core?.ranIds()).toEqual([]);
    const editor = document.querySelector(".ProseMirror");
    expect(editor?.classList.contains("paseo-prompt-block-cursor-on")).toBe(true);

    // Normal mode with nothing pending: vim takes no Escape, and the interrupt runs.
    await userEvent.keyboard("{Escape}");
    expect(handleCancelAgent).toHaveBeenCalledOnce();
    expect(vim?.getStatus().mode).toBe("normal");
    expect(core?.ranIds()).toEqual([]);
  });

  it("interrupts from Insert mode on the key the user rebound interrupt to", async () => {
    // In Settings → Shortcuts the user moved interrupt off Escape. Only Escape is vim's, so the
    // new key interrupts in every mode; after a send the composer is in Insert mode.
    const handleCancelAgent = await mountComposerWithPipeline({ "agent-interrupt": "F8" });

    await userEvent.keyboard("{F8}");
    expect(handleCancelAgent).toHaveBeenCalledOnce();
    expect(vim?.getStatus().mode).toBe("insert");

    // Escape, no longer bound to the interrupt, only leaves Insert mode.
    await userEvent.keyboard("{Escape}");
    expect(vim?.getStatus().mode).toBe("normal");
    expect(handleCancelAgent).toHaveBeenCalledOnce();
  });

  it("interrupts from Insert mode on Shift+Escape, rebound to interrupt", async () => {
    // Vim takes no Escape with a modifier, so the composer leaves it to the interrupt.
    const handleCancelAgent = await mountComposerWithPipeline({
      "agent-interrupt": "Shift+Escape",
    });

    await userEvent.keyboard("{Shift>}{Escape}{/Shift}");
    expect(handleCancelAgent).toHaveBeenCalledOnce();
    expect(vim?.getStatus().mode).toBe("insert");
  });
});
