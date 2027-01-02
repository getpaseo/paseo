import React from "react";
import { cleanup, render } from "@testing-library/react";
import { Dimensions } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { MessagePayload, TextReplacement } from "@/composer/types";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import type { SendShortcut } from "@/hooks/use-settings";
import { HardwareKeyboardPresenceProvider, type HardwareKeyboardPresenceSource } from "@/keyboard";
import { createHardwareKeyboardPresence } from "@/keyboard/internal/hardware-presence";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { createConnectedHostClient } from "@/test/connected-host";
import { MessageInput } from "./input";

const DICTATION_TARGET = { key: "draft", sendsTo: "draft", open: null };

vi.stubGlobal("React", React);

const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false };
const COARSE_POINTER_SNAPSHOT = { finePointer: false, touchScreen: true };

const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => false,
};

const COARSE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => COARSE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => true,
};

const NO_HARDWARE_KEYBOARD: HardwareKeyboardPresenceSource = createHardwareKeyboardPresence({
  read: () => false,
  watch: () => () => {},
});

const EMPTY_REPLACEMENT: TextReplacement = {
  kind: "initial",
  key: "initial:0",
  documentKey: "initial",
  text: "",
};

const EMPTY_ATTACHMENTS: [] = [];
const EMPTY_MENU_ITEMS: [] = [];
function getEmptyMenuItems(): [] {
  return EMPTY_MENU_ITEMS;
}
const NOOP = () => {};

function renderComposer(options: {
  sendShortcut?: SendShortcut;
  pointer?: PointerCapabilitiesSource;
  hardwareKeyboard?: HardwareKeyboardPresenceSource;
  onSubmit: (payload: MessagePayload) => void;
}) {
  // The draft the composer last reported to its owner.
  let draft = "";
  const Harness = () => {
    const [value, setValue] = React.useState("");
    const handleChangeText = React.useCallback((text: string) => {
      draft = text;
      setValue(text);
    }, []);
    const handleSubmit = React.useCallback((payload: MessagePayload) => {
      options.onSubmit(payload);
      draft = "";
      setValue("");
    }, []);
    return (
      <CoreRegistriesProvider>
        <ViewportProvider>
          <ToastProvider>
            <PointerCapabilitiesProvider value={options.pointer ?? FINE_POINTER_SOURCE}>
              <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
                <MessageInput
                  value={value}
                  onChangeText={handleChangeText}
                  onSubmit={handleSubmit}
                  attachments={EMPTY_ATTACHMENTS}
                  cwd="/workspace"
                  getAttachmentMenuItems={getEmptyMenuItems}
                  client={null}
                  defaultSendBehavior="interrupt"
                  sendShortcut={options.sendShortcut ?? "enter"}
                  dictationTarget={DICTATION_TARGET}
                  muteAudioWhileDictating={false}
                  textReplacement={EMPTY_REPLACEMENT}
                />
              </ComposerKeyboardScopeProvider>
            </PointerCapabilitiesProvider>
          </ToastProvider>
        </ViewportProvider>
      </CoreRegistriesProvider>
    );
  };

  const tree = options.hardwareKeyboard ? (
    <HardwareKeyboardPresenceProvider value={options.hardwareKeyboard}>
      <Harness />
    </HardwareKeyboardPresenceProvider>
  ) : (
    <Harness />
  );

  render(tree);
  return { draft: () => draft };
}

describe("MessageInput Enter-to-send across compact and desktop/touch capabilities", () => {
  beforeEach(() => {
    delete window.paseoDesktop;
  });

  afterEach(async () => {
    cleanup();
    delete window.paseoDesktop;
    await page.viewport(1280, 800);
  });

  it("submits on Enter and inserts newline on Shift+Enter in a narrow desktop web viewport (520px)", async () => {
    await page.viewport(520, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(520);

    const submitted: MessagePayload[] = [];
    const composer = renderComposer({ onSubmit: (payload) => submitted.push(payload) });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "hello compact web");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await expect.poll(composer.draft).toBe("hello compact web\n");
    expect(submitted).toEqual([]);

    await userEvent.type(textbox, "second line");
    await userEvent.keyboard("{Enter}");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.text).toBe("hello compact web\nsecond line");
  });

  it("respects mod-enter in a narrow desktop web viewport (520px)", async () => {
    await page.viewport(520, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(520);

    const submitted: MessagePayload[] = [];
    const composer = renderComposer({
      sendShortcut: "mod-enter",
      onSubmit: (payload) => submitted.push(payload),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "line 1");
    await userEvent.keyboard("{Enter}");
    await expect.poll(composer.draft).toBe("line 1\n");
    expect(submitted).toEqual([]);

    await userEvent.type(textbox, "line 2");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.text).toBe("line 1\nline 2");
  });

  it("inserts newline on Enter without submitting in a narrow touch-only mobile web viewport (390px)", async () => {
    await page.viewport(390, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);

    const submitted: MessagePayload[] = [];
    const composer = renderComposer({
      pointer: COARSE_POINTER_SOURCE,
      hardwareKeyboard: NO_HARDWARE_KEYBOARD,
      onSubmit: (payload) => submitted.push(payload),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "touch draft");
    await userEvent.keyboard("{Enter}");
    await expect.poll(composer.draft).toBe("touch draft\n");
    expect(submitted).toEqual([]);

    await userEvent.type(textbox, "second line");
    await expect.poll(composer.draft).toBe("touch draft\nsecond line");
    expect(submitted).toEqual([]);
  });

  it("builds attachment menu items lazily when opened rather than on render", async () => {
    await page.viewport(1280, 800);
    const onSelectItem = vi.fn();
    const getItems = vi.fn(() => [
      { id: "sample", label: "Sample attachment", onSelect: onSelectItem },
    ]);
    const connectedClient = createConnectedHostClient({ serverId: "srv-attach" });

    render(
      <CoreRegistriesProvider>
        <ViewportProvider>
          <ToastProvider>
            <PointerCapabilitiesProvider value={FINE_POINTER_SOURCE}>
              <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
                <MessageInput
                  value=""
                  onChangeText={NOOP}
                  onSubmit={NOOP}
                  attachments={EMPTY_ATTACHMENTS}
                  cwd="/workspace"
                  getAttachmentMenuItems={getItems}
                  client={connectedClient}
                  defaultSendBehavior="interrupt"
                  sendShortcut="enter"
                  dictationTarget={DICTATION_TARGET}
                  muteAudioWhileDictating={false}
                  textReplacement={EMPTY_REPLACEMENT}
                />
              </ComposerKeyboardScopeProvider>
            </PointerCapabilitiesProvider>
          </ToastProvider>
        </ViewportProvider>
      </CoreRegistriesProvider>,
    );

    expect(getItems).not.toHaveBeenCalled();

    const attachButton = page.getByTestId("message-input-attach-button");
    await attachButton.click();
    expect(getItems).toHaveBeenCalled();

    const menuItem = page.getByTestId("message-input-attachment-menu-item-sample");
    await menuItem.click();
    expect(onSelectItem).toHaveBeenCalledTimes(1);
  });

  // Keep this last: getIsElectron() latches true once window.paseoDesktop is observed.
  it("submits on Enter in a narrow Electron window even when pointer/hardware presence reports coarse", async () => {
    window.paseoDesktop = { platform: "linux" };
    await page.viewport(520, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(520);

    const submitted: MessagePayload[] = [];
    renderComposer({
      pointer: COARSE_POINTER_SOURCE,
      hardwareKeyboard: NO_HARDWARE_KEYBOARD,
      onSubmit: (payload) => submitted.push(payload),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "electron narrow");
    await userEvent.keyboard("{Enter}");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.text).toBe("electron narrow");
  });
});

describe("MessageInput paste of a headerless email table", () => {
  beforeEach(() => {
    delete window.paseoDesktop;
  });

  afterEach(() => {
    cleanup();
    delete window.paseoDesktop;
  });

  it("inserts readable text with the link instead of the table markup", async () => {
    const composer = renderComposer({ onSubmit: () => {} });
    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const input = textbox.element();
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/html",
      '<table style="width:544px"><tbody><tr><td>Workflow failed</td></tr><tr><td><a href="https://example.com/run">View run</a></td></tr></tbody></table>',
    );
    clipboardData.setData("text/plain", "Workflow failed\nView run");
    const pasted = input.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
    );
    expect(pasted).toBe(false);
    await expect.poll(composer.draft).toBe("Workflow failed\n[View run](https://example.com/run)");
  });
});

describe("MessageInput paste of a full page", () => {
  beforeEach(() => {
    delete window.paseoDesktop;
  });

  afterEach(() => {
    cleanup();
    delete window.paseoDesktop;
  });

  it("inserts the plain text of a page-sized clipboard copy", async () => {
    const composer = renderComposer({ onSubmit: () => {} });
    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const input = textbox.element();
    const nav = Array.from(
      { length: 114 },
      (_, index) => `<a href="https://example.com/${index}">nav ${index}</a>`,
    ).join(" ");
    const plain = "Skip to content\nNone selected\nPage text";
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/html",
      `<nav>${nav}</nav><main>${"Page text ".repeat(25_000)}</main>`,
    );
    clipboardData.setData("text/plain", plain);
    const pasted = input.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
    );
    expect(pasted).toBe(false);
    await expect.poll(composer.draft).toBe(plain);
  });
});
