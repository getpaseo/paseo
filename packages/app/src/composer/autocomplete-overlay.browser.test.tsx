import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { RetainedPanel } from "@/components/retained-panel";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { TextReplacement } from "@/composer/types";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { dictationStore } from "@/dictation";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { useAutocomplete } from "@/hooks/use-autocomplete";
import { createHardwareKeyboardTestRig } from "@/keyboard/testing";
import { promptCompletion } from "@/rich-text";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { installSyntheticMicrophone } from "@/test-utils/synthetic-microphone";
import { MessageInput, type ComposerKeyPressEvent, type MessageInputRef } from "./input/input";
import { useComposerAutocompleteOverlay } from "./autocomplete-overlay";

vi.stubGlobal("React", React);

const DICTATION_TARGET = { key: "autocomplete-overlay-draft", sendsTo: "draft", open: null };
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
  inputHandleRef,
  overlayVisibleStates,
}: {
  panelActive: boolean;
  paneFocused?: boolean;
  activeComposer: boolean;
  inputHandleRef?: React.RefObject<MessageInputRef | null>;
  overlayVisibleStates?: boolean[];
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
                  inputHandleRef={inputHandleRef}
                  overlayVisibleStates={overlayVisibleStates}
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
  inputHandleRef,
  overlayVisibleStates,
}: {
  inputHandleRef?: React.RefObject<MessageInputRef | null>;
  overlayVisibleStates?: boolean[];
}) {
  const localInputRef = React.useRef<MessageInputRef | null>(null);
  const inputRef = inputHandleRef ?? localInputRef;
  const [value, setValue] = React.useState("/");
  const [isInputFocused, setIsInputFocused] = React.useState(false);
  const [isEditorCovered, setIsEditorCovered] = React.useState(false);
  const handleOverlayVisibleChange = React.useCallback(
    (visible: boolean) => {
      setIsEditorCovered(visible);
      if (overlayVisibleStates && overlayVisibleStates.at(-1) !== visible) {
        overlayVisibleStates.push(visible);
      }
    },
    [overlayVisibleStates],
  );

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
    enabled: true,
    isShown: true,
    isInputFocused,
    isEditorCovered,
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
      onOverlayVisibleChange={handleOverlayVisibleChange}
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

  it("claims overlay keys on real MessageInput focus, releases on blur/hide/dictation, and inserts on Enter", async () => {
    installSyntheticMicrophone();
    const rig = createHardwareKeyboardTestRig();
    const inputHandleRef = React.createRef<MessageInputRef | null>();
    const overlayVisibleStates: boolean[] = [];
    try {
      const { rerender } = render(
        <FocusedComposerHarness
          panelActive
          activeComposer
          inputHandleRef={inputHandleRef}
          overlayVisibleStates={overlayVisibleStates}
        />,
      );

      // Unfocused composer must not claim hardware keys even while `/` is in the draft.
      expect(rig.currentIosOverlayKeys()).toEqual([]);
      expect(overlayVisibleStates).toEqual([false]);

      // Focusing MessageInput forwards onFocusChange(true) -> overlay claims autocomplete keys.
      const textbox = page.getByRole("textbox", { name: "Message agent..." });
      await textbox.click();
      await expect
        .poll(() => rig.currentIosOverlayKeys())
        .toEqual(["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]);

      // Starting real dictation drives MessageInput's own onOverlayVisibleChange(true),
      // releasing autocomplete keys so Enter cannot accept suggestions over dictation.
      const startFailure = await dictationStore.start({
        target: DICTATION_TARGET,
        serverId: "srv-1",
        muteOutput: false,
      });
      expect(startFailure).toBeNull();
      await expect.poll(() => overlayVisibleStates).toEqual([false, true]);
      await expect.poll(() => rig.currentIosOverlayKeys()).toEqual([]);
      act(() => rig.press("Enter"));
      expect(inputHandleRef.current?.getText()).toBe("/");

      // Cancelling dictation clears MessageInput's overlay and restores fine-pointer focus and keys.
      await dictationStore.cancel(DICTATION_TARGET.key);
      await expect.poll(() => overlayVisibleStates).toEqual([false, true, false]);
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
      await dictationStore.cancel(DICTATION_TARGET.key);
      cleanup();
      rig.cleanup();
    }
  });
});
