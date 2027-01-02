import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { RetainedPanel, useRetainedPanelActive } from "@/components/retained-panel";
import { ComposerKeyboardScopeProvider, useComposerKeyboardScope } from "@/composer/keyboard-scope";
import type { TextReplacement } from "@/composer/types";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { useAutocomplete } from "@/hooks/use-autocomplete";
import { createHardwareKeyboardTestRig } from "@/keyboard/testing";
import { promptCompletion } from "@/rich-text";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { MessageInput, type ComposerKeyPressEvent, type MessageInputRef } from "./input/input";
import { useComposerAutocompleteOverlay } from "./autocomplete-overlay";

vi.stubGlobal("React", React);

const DICTATION_TARGET = { key: "draft", sendsTo: "draft", open: null };
const EMPTY_ATTACHMENTS: [] = [];
const EMPTY_MENU_ITEMS: [] = [];
function getEmptyMenuItems(): [] {
  return EMPTY_MENU_ITEMS;
}
const NOOP = () => {};
const SLASH_REPLACEMENT: TextReplacement = {
  kind: "initial",
  key: "initial:0",
  documentKey: "initial",
  text: "/",
};
const OPTIONS = ["/compact", "/help"] as const;
const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false };
const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => false,
};

function FocusedComposerHarness({
  panelActive,
  paneFocused = panelActive,
  activeComposer,
  isEditorCovered = false,
  inputHandleRef,
}: {
  panelActive: boolean;
  paneFocused?: boolean;
  activeComposer: boolean;
  isEditorCovered?: boolean;
  inputHandleRef?: React.RefObject<MessageInputRef | null>;
}) {
  return (
    <CoreRegistriesProvider>
      <ViewportProvider>
        <ToastProvider>
          <PointerCapabilitiesProvider value={FINE_POINTER_SOURCE}>
            <RetainedPanel active={panelActive}>
              <ComposerKeyboardScopeProvider
                isPaneFocused={paneFocused}
                isActiveComposer={activeComposer}
                isCommandCenterTarget={activeComposer}
              >
                <ComposerFocusOverlayBridge
                  isEditorCovered={isEditorCovered}
                  inputHandleRef={inputHandleRef}
                />
                <button type="button">Outside</button>
              </ComposerKeyboardScopeProvider>
            </RetainedPanel>
          </PointerCapabilitiesProvider>
        </ToastProvider>
      </ViewportProvider>
    </CoreRegistriesProvider>
  );
}

function ComposerFocusOverlayBridge({
  isEditorCovered,
  inputHandleRef,
}: {
  isEditorCovered: boolean;
  inputHandleRef?: React.RefObject<MessageInputRef | null>;
}) {
  const localInputRef = React.useRef<MessageInputRef | null>(null);
  const inputRef = inputHandleRef ?? localInputRef;
  const [value, setValue] = React.useState("/");
  const [isInputFocused, setIsInputFocused] = React.useState(false);
  const isPanelActive = useRetainedPanelActive();
  const { isActiveComposer } = useComposerKeyboardScope();
  const inputRevealed = isPanelActive && isActiveComposer;

  const completion = promptCompletion(value, value.length);
  const autocomplete = useAutocomplete<string, ComposerKeyPressEvent>({
    isVisible: completion !== null,
    options: OPTIONS,
    query: completion?.query ?? "",
    scope: "srv:agent",
    onSelectOption: (option) => {
      const nextValue = `${option} `;
      inputRef.current?.replaceText(nextValue);
      setValue(nextValue);
    },
    onEscape: () => {
      inputRef.current?.replaceText("");
      setValue("");
    },
  });

  useComposerAutocompleteOverlay({
    active: inputRevealed && isInputFocused && !isEditorCovered,
    keys: autocomplete.handledKeys,
    getInputSnapshot: () =>
      inputRef.current?.getInputSnapshot() ?? {
        text: value,
        selection: { start: value.length, end: value.length },
      },
    onKeyPress: autocomplete.onKeyPress,
  });

  return (
    <MessageInput
      ref={inputRef}
      value={value}
      onChangeText={setValue}
      onSubmit={NOOP}
      onFocusChange={setIsInputFocused}
      attachments={EMPTY_ATTACHMENTS}
      cwd="/workspace"
      getAttachmentMenuItems={getEmptyMenuItems}
      client={null}
      defaultSendBehavior="interrupt"
      sendShortcut="enter"
      dictationTarget={DICTATION_TARGET}
      muteAudioWhileDictating={false}
      textReplacement={SLASH_REPLACEMENT}
    />
  );
}

describe("composer autocomplete overlay focus and reveal lifecycle", () => {
  afterEach(() => {
    cleanup();
  });

  it("claims overlay keys on real MessageInput focus, releases on blur/hide/cover without blurring, and inserts on Enter", async () => {
    const rig = createHardwareKeyboardTestRig();
    const inputHandleRef = React.createRef<MessageInputRef | null>();
    try {
      const { rerender } = render(
        <FocusedComposerHarness panelActive activeComposer inputHandleRef={inputHandleRef} />,
      );

      // Unfocused composer must not claim hardware keys even while `/` is in the draft.
      expect(rig.currentIosOverlayKeys()).toEqual([]);

      // Focusing MessageInput forwards onFocusChange(true) -> overlay claims autocomplete keys.
      const textbox = page.getByRole("textbox", { name: "Message agent..." });
      await textbox.click();
      await expect
        .poll(() => rig.currentIosOverlayKeys())
        .toEqual(["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]);

      // Covering the editor (dictation/voice) releases keys without blurring the input, then reclaims.
      rerender(
        <FocusedComposerHarness
          panelActive
          activeComposer
          isEditorCovered
          inputHandleRef={inputHandleRef}
        />,
      );
      expect(rig.currentIosOverlayKeys()).toEqual([]);
      expect(inputHandleRef.current?.isFocused()).toBe(true);

      rerender(
        <FocusedComposerHarness
          panelActive
          activeComposer
          isEditorCovered={false}
          inputHandleRef={inputHandleRef}
        />,
      );
      await expect
        .poll(() => rig.currentIosOverlayKeys())
        .toEqual(["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]);

      // Covering the composer scope releases and reclaims keys.
      rerender(
        <FocusedComposerHarness
          panelActive
          activeComposer={false}
          inputHandleRef={inputHandleRef}
        />,
      );
      await expect.poll(() => rig.currentIosOverlayKeys()).toEqual([]);

      rerender(
        <FocusedComposerHarness panelActive activeComposer inputHandleRef={inputHandleRef} />,
      );
      await expect
        .poll(() => rig.currentIosOverlayKeys())
        .toEqual(["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]);

      // Hiding the retained panel releases keys even while pane focus is still true.
      rerender(
        <FocusedComposerHarness
          panelActive={false}
          paneFocused
          activeComposer
          inputHandleRef={inputHandleRef}
        />,
      );
      expect(rig.currentIosOverlayKeys()).toEqual([]);

      // Returning from an unfocused retained tab restores fine-pointer focus and reclaims keys.
      rerender(
        <FocusedComposerHarness
          panelActive={false}
          paneFocused={false}
          activeComposer
          inputHandleRef={inputHandleRef}
        />,
      );
      await expect.poll(() => rig.currentIosOverlayKeys()).toEqual([]);

      rerender(
        <FocusedComposerHarness
          panelActive
          paneFocused
          activeComposer
          inputHandleRef={inputHandleRef}
        />,
      );
      await expect
        .poll(() => rig.currentIosOverlayKeys())
        .toEqual(["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]);

      // Blurring MessageInput forwards onFocusChange(false) -> overlay releases keys.
      await page.getByRole("button", { name: "Outside" }).click();
      await expect.poll(() => rig.currentIosOverlayKeys()).toEqual([]);

      // Re-focusing and dispatching hardware Enter inserts the highlighted suggestion into the editor.
      await textbox.click();
      await expect
        .poll(() => rig.currentIosOverlayKeys())
        .toEqual(["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]);
      act(() => rig.press("Enter"));
      await expect.poll(() => rig.currentIosOverlayKeys()).toEqual([]);
      await expect.poll(() => inputHandleRef.current?.getText()).toBe("/help ");
      await expect.element(textbox).toHaveTextContent("/help");
    } finally {
      cleanup();
      rig.cleanup();
    }
  });
});
