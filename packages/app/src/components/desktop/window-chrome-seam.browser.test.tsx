import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface.web";
import { DesktopWindowControls } from "@/components/desktop/window-controls";
import { i18n } from "@/i18n/i18next";
import { WindowChromeProvider } from "@/utils/desktop-window";

vi.stubGlobal("React", React);

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(() => {
  act(() => root.render(null));
  delete (window as { paseoDesktop?: unknown }).paseoDesktop;
});

function installElectronDesktop(mode: "native-mac" | "custom-windows" | "custom-linux") {
  let isFullscreen = false;
  let isMaximized = false;
  let resizeHandler: (() => void) | null = null;
  const actions: string[] = [];

  Object.assign(window, {
    paseoDesktop: {
      platform: mode === "native-mac" ? "darwin" : "linux",
      windowChromeMode: mode,
      window: {
        getCurrentWindow: () => ({
          minimize: async () => {
            actions.push("minimize");
          },
          toggleMaximize: async () => {
            actions.push("toggleMaximize");
          },
          close: async () => {
            actions.push("close");
          },
          isFullscreen: async () => isFullscreen,
          isMaximized: async () => isMaximized,
          onResized: (handler: () => void) => {
            resizeHandler = handler;
            return () => {
              if (resizeHandler === handler) resizeHandler = null;
            };
          },
        }),
      },
    },
  });

  return {
    actions,
    async emitResize(next: { isFullscreen?: boolean; isMaximized?: boolean }) {
      if (next.isFullscreen !== undefined) isFullscreen = next.isFullscreen;
      if (next.isMaximized !== undefined) isMaximized = next.isMaximized;
      await act(async () => {
        resizeHandler?.();
        await Promise.resolve();
        await Promise.resolve();
      });
    },
  };
}

describe("window chrome seam", () => {
  it("renders no drag region outside Electron and renders drag overlay + resizer in Electron", () => {
    act(() =>
      root.render(
        <TitlebarDragSurface testID="drag-surface">
          <Text>Title</Text>
        </TitlebarDragSurface>,
      ),
    );
    expect(container.querySelector("[data-window-drag-region]")).toBeNull();

    installElectronDesktop("custom-linux");
    act(() =>
      root.render(
        <>
          <TitlebarDragSurface testID="drag-surface-on">
            <Text>Title</Text>
          </TitlebarDragSurface>
          <TitlebarDragSurface testID="drag-surface-off" draggable={false}>
            <Text>Static</Text>
          </TitlebarDragSurface>
        </>,
      ),
    );

    const onSurface = container.querySelector('[data-testid="drag-surface-on"]');
    const offSurface = container.querySelector('[data-testid="drag-surface-off"]');
    const dragRegions = onSurface?.querySelectorAll("[data-window-drag-region]");
    expect(dragRegions?.length).toBe(1);
    const dragOverlay = dragRegions?.[0] as HTMLElement;
    expect(getComputedStyle(dragOverlay).position).toBe("absolute");
    expect(getComputedStyle(dragOverlay).getPropertyValue("-webkit-app-region")).toBe("drag");
    const resizer = dragOverlay.nextElementSibling as HTMLElement | null;
    expect(resizer).not.toBeNull();
    expect(getComputedStyle(resizer as HTMLElement).position).toBe("absolute");
    expect(getComputedStyle(resizer as HTMLElement).top).toBe("0px");
    expect(getComputedStyle(resizer as HTMLElement).height).toBe("4px");
    expect(getComputedStyle(resizer as HTMLElement).getPropertyValue("-webkit-app-region")).toBe(
      "no-drag",
    );
    expect(offSurface?.querySelectorAll("[data-window-drag-region]").length).toBe(0);
    expect(
      [...(offSurface?.querySelectorAll("div") ?? [])].some(
        (node) => getComputedStyle(node).getPropertyValue("-webkit-app-region") === "no-drag",
      ),
    ).toBe(false);
  });

  it("drives DesktopWindowControls through WindowChromeProvider and DesktopCaptionButton", async () => {
    await i18n.changeLanguage("en");
    const electron = installElectronDesktop("custom-linux");

    await act(async () => {
      root.render(
        <WindowChromeProvider>
          <DesktopWindowControls />
        </WindowChromeProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const controls = container.querySelector('[data-testid="desktop-window-controls"]');
    expect(controls?.getAttribute("data-window-no-drag")).toBe("");
    const minimizeBtn = container.querySelector('[aria-label="Minimize window"]');
    const maximizeBtn = container.querySelector('[aria-label="Maximize window"]');
    const closeBtn = container.querySelector('[aria-label="Close window"]');
    expect(minimizeBtn).not.toBeNull();
    expect(maximizeBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      (minimizeBtn as HTMLElement).click();
      (maximizeBtn as HTMLElement).click();
      (closeBtn as HTMLElement).click();
      await Promise.resolve();
    });
    expect(electron.actions).toEqual(["minimize", "toggleMaximize", "close"]);

    await electron.emitResize({ isMaximized: true });
    expect(container.querySelector('[aria-label="Restore window"]')).not.toBeNull();

    await electron.emitResize({ isFullscreen: true });
    expect(container.querySelector('[data-testid="desktop-window-controls"]')).toBeNull();
  });
});
