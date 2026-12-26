import { page } from "vitest/browser";
import { CompactSidebarTopChrome } from "./compact-sidebar-top-chrome";
import { createSettledPanelStore, SettledPanelContext } from "@/mobile-panels/settled-panel";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Dimensions, Text } from "react-native";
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

    expectChrome("drag-surface-on", true);
    expectChrome("drag-surface-off", false);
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

function expectChrome(testID: string, active: boolean) {
  const surface = container.querySelector(`[data-testid="${testID}"]`)!;
  const regions = surface.querySelectorAll("[data-window-drag-region]");
  const edges = [...surface.querySelectorAll("*")].filter(
    (node) => getComputedStyle(node).getPropertyValue("-webkit-app-region") === "no-drag",
  );
  expect(regions).toHaveLength(active ? 1 : 0);
  expect(edges).toHaveLength(active ? 1 : 0);
  if (!active) return;
  const overlay = getComputedStyle(regions[0]);
  expect(overlay.position).toBe("absolute");
  expect(overlay.getPropertyValue("-webkit-app-region")).toBe("drag");
  const edge = getComputedStyle(edges[0]);
  expect(edge.position).toBe("absolute");
  expect(edge.top).toBe("0px");
  expect(edge.height).toBe("4px");
}

it.each([480, 1024])(
  "keeps drag and resize regions on the right surfaces at %ipx",
  async (width) => {
    await page.viewport(width, 800);
    await vi.waitFor(() => expect(Dimensions.get("window").width).toBe(width));
    const compact = width < 600;
    installElectronDesktop("custom-windows");
    const settled = createSettledPanelStore({ target: "agent", revision: 0 });
    act(() =>
      root.render(
        <SettledPanelContext.Provider value={settled}>
          <TitlebarDragSurface testID="center">
            <Text>New workspace</Text>
          </TitlebarDragSurface>
          <div data-testid="drawer">
            {compact ? (
              <CompactSidebarTopChrome />
            ) : (
              <TitlebarDragSurface>
                <Text>Sidebar</Text>
              </TitlebarDragSurface>
            )}
          </div>
        </SettledPanelContext.Provider>,
      ),
    );

    expectChrome("center", true);
    expectChrome("drawer", !compact);
    act(() => settled.setState({ target: "agent-list", revision: 1 }));
    expectChrome("center", !compact);
    expectChrome("drawer", true);
    act(() => settled.setState({ target: "agent", revision: 2 }));
    expectChrome("center", true);
    expectChrome("drawer", !compact);
  },
);
