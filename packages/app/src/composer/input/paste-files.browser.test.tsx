import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { ImageAttachment, MessagePayload, TextReplacement } from "@/composer/types";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import type { ClipboardFilesDataLike } from "@/utils/image-attachments-from-files";
import { MessageInput } from "./input";

vi.stubGlobal("React", React);

const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false };
const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => false,
};

const EMPTY_REPLACEMENT: TextReplacement = {
  kind: "initial",
  key: "initial:0",
  text: "",
};

const EMPTY_ATTACHMENTS: [] = [];
const EMPTY_MENU_ITEMS: [] = [];
const CONNECTED_CLIENT = {
  isConnected: true,
  on: () => () => {},
  subscribeConnectionStatus: () => () => {},
  subscribeRawMessages: () => () => {},
} as never;
const DISCONNECTED_CLIENT = {
  isConnected: false,
  on: () => () => {},
  subscribeConnectionStatus: () => () => {},
  subscribeRawMessages: () => () => {},
} as never;

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function createTestAttachmentStore(): AttachmentStore {
  let sequence = 0;
  return {
    storageType: "web-indexeddb",
    async save(input) {
      sequence += 1;
      const id = input.id ?? `att-${sequence}`;
      return {
        id,
        mimeType: input.mimeType ?? "image/png",
        storageType: "web-indexeddb",
        storageKey: id,
        fileName: input.fileName ?? null,
        byteSize: input.source.kind === "blob" ? input.source.blob.size : 0,
        createdAt: 1700000000000 + sequence,
      };
    },
    async encodeBase64() {
      throw new Error("not used in this test");
    },
    async readBytes() {
      throw new Error("not used in this test");
    },
    async resolvePreviewUrl() {
      throw new Error("not used in this test");
    },
    async delete() {},
    async garbageCollect() {},
  };
}

function renderComposer(options: {
  client?: typeof CONNECTED_CLIENT;
  disabled?: boolean;
  isSubmitLoading?: boolean;
  onPasteFiles?: (files: File[]) => void;
  onAddImages?: (images: ImageAttachment[]) => void;
}) {
  const Harness = () => {
    const [value, setValue] = React.useState("");
    const handleSubmit = React.useCallback((_payload: MessagePayload) => {
      setValue("");
    }, []);
    return (
      <CoreRegistriesProvider>
        <ViewportProvider>
          <ToastProvider>
            <PointerCapabilitiesProvider value={FINE_POINTER_SOURCE}>
              <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
                <MessageInput
                  value={value}
                  onChangeText={setValue}
                  onSubmit={handleSubmit}
                  attachments={EMPTY_ATTACHMENTS}
                  cwd="/workspace"
                  attachmentMenuItems={EMPTY_MENU_ITEMS}
                  client={options.client ?? CONNECTED_CLIENT}
                  disabled={options.disabled}
                  isSubmitLoading={options.isSubmitLoading}
                  onPasteFiles={options.onPasteFiles}
                  onAddImages={options.onAddImages}
                  defaultSendBehavior="interrupt"
                  sendShortcut="enter"
                  textReplacement={EMPTY_REPLACEMENT}
                />
              </ComposerKeyboardScopeProvider>
            </PointerCapabilitiesProvider>
          </ToastProvider>
        </ViewportProvider>
      </CoreRegistriesProvider>
    );
  };

  return render(<Harness />);
}

function dispatchFilePaste(element: Element, files: File[]): boolean {
  const clipboardData = new DataTransfer();
  for (const file of files) {
    clipboardData.items.add(file);
  }
  const event = new ClipboardEvent("paste", {
    clipboardData,
    bubbles: true,
    cancelable: true,
  });
  return !element.dispatchEvent(event);
}

function dispatchCustomClipboardPaste(
  element: Element,
  clipboardData: ClipboardFilesDataLike & { getData?: (format: string) => string },
): boolean {
  const event = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: () => "",
      ...clipboardData,
    },
  });
  return !element.dispatchEvent(event);
}

describe("MessageInput desktop file paste", () => {
  beforeEach(() => {
    window.paseoDesktop = { platform: "win32" };
    __setAttachmentStoreForTests(createTestAttachmentStore());
  });

  afterEach(() => {
    cleanup();
    __setAttachmentStoreForTests(null);
    delete window.paseoDesktop;
  });

  it("attaches an Excel file pasted into the Windows Electron composer", async () => {
    const pastedBatches: File[][] = [];
    renderComposer({
      onPasteFiles: (files) => pastedBatches.push(files),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const element = textbox.element();

    const workbook = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: XLSX_MIME,
    });
    const canceled = dispatchFilePaste(element, [workbook]);

    expect(canceled).toBe(true);
    expect(pastedBatches).toHaveLength(1);
    expect(pastedBatches[0]?.map((file) => file.name)).toEqual(["report.xlsx"]);
  });

  it("splits a mixed Excel file and raster image paste without duplicating the image", async () => {
    const pastedBatches: File[][] = [];
    const addedImageBatches: ImageAttachment[][] = [];
    renderComposer({
      onPasteFiles: (files) => pastedBatches.push(files),
      onAddImages: (images) => addedImageBatches.push(images),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const element = textbox.element();

    const workbook = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: XLSX_MIME,
    });
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "chart.png", {
      type: "image/png",
    });
    const canceled = dispatchFilePaste(element, [workbook, image]);

    expect(canceled).toBe(true);
    expect(pastedBatches).toHaveLength(1);
    expect(pastedBatches[0]?.map((file) => file.name)).toEqual(["report.xlsx"]);
    await expect.poll(() => addedImageBatches.length).toBe(1);
    expect(addedImageBatches[0]?.map((entry) => entry.fileName)).toEqual(["chart.png"]);
  });

  it("does not intercept file paste while disconnected", async () => {
    const pastedBatches: File[][] = [];
    renderComposer({
      client: DISCONNECTED_CLIENT,
      onPasteFiles: (files) => pastedBatches.push(files),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const element = textbox.element();

    const workbook = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: XLSX_MIME,
    });
    const canceled = dispatchFilePaste(element, [workbook]);

    expect(canceled).toBe(false);
    expect(pastedBatches).toEqual([]);
  });

  it("does not intercept file paste while submitting", async () => {
    const pastedBatches: File[][] = [];
    renderComposer({
      isSubmitLoading: true,
      onPasteFiles: (files) => pastedBatches.push(files),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const element = textbox.element();

    const workbook = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: XLSX_MIME,
    });
    const canceled = dispatchFilePaste(element, [workbook]);

    expect(canceled).toBe(false);
    expect(pastedBatches).toEqual([]);
  });

  it("ignores pasted directory entries", async () => {
    const pastedBatches: File[][] = [];
    renderComposer({
      onPasteFiles: (files) => pastedBatches.push(files),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const element = textbox.element();

    const directoryPlaceholder = new File([], "reports-folder", { type: "" });
    const workbook = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: XLSX_MIME,
    });

    const directoryOnlyCanceled = dispatchCustomClipboardPaste(element, {
      items: [
        {
          kind: "file",
          type: "",
          getAsFile: () => directoryPlaceholder,
          webkitGetAsEntry: () => ({ isDirectory: true }),
        },
      ],
      files: [directoryPlaceholder],
    });

    expect(directoryOnlyCanceled).toBe(false);
    expect(pastedBatches).toEqual([]);

    const mixedCanceled = dispatchCustomClipboardPaste(element, {
      items: [
        {
          kind: "file",
          type: "",
          getAsFile: () => directoryPlaceholder,
          webkitGetAsEntry: () => ({ isDirectory: true }),
        },
        {
          kind: "file",
          type: XLSX_MIME,
          getAsFile: () => workbook,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        },
      ],
      files: [directoryPlaceholder, workbook],
    });

    expect(mixedCanceled).toBe(true);
    expect(pastedBatches).toHaveLength(1);
    expect(pastedBatches[0]?.map((file) => file.name)).toEqual(["report.xlsx"]);
  });

  it("does not intercept file paste while disabled", async () => {
    const pastedBatches: File[][] = [];
    renderComposer({
      disabled: true,
      onPasteFiles: (files) => pastedBatches.push(files),
    });

    const element = page.getByRole("textbox", { name: "Message agent..." }).element();
    const workbook = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: XLSX_MIME,
    });
    const canceled = dispatchFilePaste(element, [workbook]);

    expect(canceled).toBe(false);
    expect(pastedBatches).toEqual([]);
  });

  it("pastes plain text and linked HTML without invoking onPasteFiles", async () => {
    const pastedBatches: File[][] = [];
    renderComposer({
      onPasteFiles: (files) => pastedBatches.push(files),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    const element = textbox.element();

    const plainClipboard = new DataTransfer();
    plainClipboard.setData("text/plain", "hello world");
    const plainCanceled = !element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: plainClipboard,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(plainCanceled).toBe(false);
    expect(pastedBatches).toEqual([]);

    const linkedClipboard = new DataTransfer();
    linkedClipboard.setData(
      "text/html",
      '<a href="https://example.com/issues/13780">Issue 13780</a>',
    );
    linkedClipboard.setData("text/plain", "Issue 13780");
    const linkedCanceled = !element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: linkedClipboard,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(linkedCanceled).toBe(true);
    expect(pastedBatches).toEqual([]);
    await expect.element(textbox).toHaveValue("[Issue 13780](https://example.com/issues/13780)");
  });
});
