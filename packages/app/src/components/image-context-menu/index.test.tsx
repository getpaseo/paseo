// @vitest-environment jsdom
import React, { act } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";

const { actionsState } = vi.hoisted(() => ({
  actionsState: {
    supportsImageContextMenu: true,
    copyImageFromUri: vi.fn<(uri: string) => Promise<void>>(async () => {}),
    saveImageFromUri: vi.fn<(uri: string, suggested?: string | null) => Promise<string | null>>(
      async () => "/Users/mo/Downloads/report.png",
    ),
  },
}));

vi.mock("./actions", () => ({
  get supportsImageContextMenu() {
    return actionsState.supportsImageContextMenu;
  },
  copyImageFromUri: (uri: string) => actionsState.copyImageFromUri(uri),
  saveImageFromUri: (uri: string, suggested?: string | null) =>
    actionsState.saveImageFromUri(uri, suggested),
}));

vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div data-testid="context-menu">{children}</div> : null,
  ContextMenuContent: ({ children, testID }: { children: React.ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  ContextMenuItem: ({
    children,
    onSelect,
    testID,
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
    testID?: string;
  }) => (
    <button data-testid={testID} onClick={onSelect} type="button">
      {children}
    </button>
  ),
}));

import { ImageContextMenu } from "./index";

const toast = {
  show: vi.fn(() => () => {}),
  copied: vi.fn(),
  error: vi.fn(),
};

beforeEach(async () => {
  await i18n.changeLanguage("en");
  actionsState.supportsImageContextMenu = true;
  actionsState.copyImageFromUri.mockReset().mockResolvedValue(undefined);
  actionsState.saveImageFromUri.mockReset().mockResolvedValue("/Users/mo/Downloads/report.png");
  toast.show.mockClear();
  toast.copied.mockClear();
  toast.error.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ANCHOR_RECT = { x: 100, y: 200, width: 0, height: 0 };

function renderMenu(props: Partial<React.ComponentProps<typeof ImageContextMenu>> = {}) {
  const onClose = vi.fn();
  const result = render(
    <I18nextProvider i18n={i18n}>
      <ToastApiProvider api={toast}>
        <ImageContextMenu
          open
          anchorRect={ANCHOR_RECT}
          uri="file:///cache/9d4f1a.png"
          suggestedFileName="shots/report.png"
          onClose={onClose}
          {...props}
        />
      </ToastApiProvider>
    </I18nextProvider>,
  );
  return { ...result, onClose };
}

describe("ImageContextMenu", () => {
  it("renders nothing when the platform capability is disabled", () => {
    actionsState.supportsImageContextMenu = false;
    const { queryByTestId } = renderMenu();
    expect(queryByTestId("image-context-menu")).toBeNull();
  });

  it("copies the image URI and reports copied toast", async () => {
    const { getByTestId } = renderMenu();
    expect(getByTestId("image-context-menu-copy").textContent).toBe("Copy Image");

    fireEvent.click(getByTestId("image-context-menu-copy"));

    await waitFor(() => expect(toast.copied).toHaveBeenCalledWith("Image"));
    expect(actionsState.copyImageFromUri).toHaveBeenCalledWith("file:///cache/9d4f1a.png");
  });

  it("saves the image with the derived original filename", async () => {
    const { getByTestId } = renderMenu();
    expect(getByTestId("image-context-menu-save").textContent).toBe("Save Image As…");

    fireEvent.click(getByTestId("image-context-menu-save"));

    await waitFor(() => expect(actionsState.saveImageFromUri).toHaveBeenCalledTimes(1));
    expect(actionsState.saveImageFromUri).toHaveBeenCalledWith(
      "file:///cache/9d4f1a.png",
      "report.png",
    );
  });

  it("shows an error toast instead of leaving an unhandled rejection when copy or save fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      actionsState.copyImageFromUri.mockRejectedValueOnce(new Error("SVG unsupported"));
      actionsState.saveImageFromUri.mockRejectedValueOnce(new Error("disk full"));

      const { getByTestId } = renderMenu();

      await act(async () => {
        fireEvent.click(getByTestId("image-context-menu-copy"));
      });
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't copy image"));

      await act(async () => {
        fireEvent.click(getByTestId("image-context-menu-save"));
      });
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save image"));
    } finally {
      warn.mockRestore();
    }
  });
});
