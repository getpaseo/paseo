import React, { act, useCallback, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { CoreRegistriesProvider, createRecordingCoreRegistries } from "@/core-actions/testing";
import { useKeyboardShortcuts } from "@/keyboard/use-shortcuts";
import { WindowLayoutProvider, WindowLayoutSurface } from "@/window-layout";
import { MermaidFullscreenViewer } from "./fullscreen-viewer.web";

vi.stubGlobal("React", React);
const statusBarInsets = { top: 32, right: 0, bottom: 20, left: 0 };
const surfaceStyle = { flex: 1 };
function noop() {}
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
afterEach(() => {
  act(() => root.render(null));
});

it("keeps the close button below the status bar when opened from a wide layout", async () => {
  await act(async () => {
    root.render(
      <CoreRegistriesProvider>
        <SafeAreaInsetsContext.Provider value={statusBarInsets}>
          <WindowLayoutProvider>
            <WindowLayoutSurface compact={false} style={surfaceStyle}>
              <MermaidFullscreenViewer
                source={"graph TD\n  A --> B"}
                colorScheme="light"
                onClose={noop}
              />
            </WindowLayoutSurface>
          </WindowLayoutProvider>
        </SafeAreaInsetsContext.Provider>
      </CoreRegistriesProvider>,
    );
  });

  const close = document.querySelector<HTMLElement>('[data-testid="mermaid-fullscreen-close"]');
  expect(close).not.toBeNull();
  expect(close!.getBoundingClientRect().top).toBeGreaterThanOrEqual(statusBarInsets.top);
});

function DiagramInRunningChat() {
  const [open, setOpen] = useState(true);
  const close = useCallback(() => setOpen(false), []);
  useKeyboardShortcuts({
    enabled: true,
    isMobile: false,
    badgeModifierKey: null,
    claimKeyDown: () => false,
    keyUp: noop,
    blur: noop,
    handled: noop,
  });
  if (!open) return null;
  return (
    <MermaidFullscreenViewer source={"graph TD\n  A --> B"} colorScheme="light" onClose={close} />
  );
}

it("closes the fullscreen diagram with Escape without interrupting the running agent", async () => {
  const registries = createRecordingCoreRegistries();
  await act(async () => {
    root.render(
      <CoreRegistriesProvider registries={registries}>
        <SafeAreaInsetsContext.Provider value={statusBarInsets}>
          <WindowLayoutProvider>
            <DiagramInRunningChat />
          </WindowLayoutProvider>
        </SafeAreaInsetsContext.Provider>
      </CoreRegistriesProvider>,
    );
  });

  const closeButton = page.getByTestId("mermaid-fullscreen-close");
  await expect.element(closeButton).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(closeButton).not.toBeInTheDocument();
  expect(registries.ranIds()).toEqual([]);

  await userEvent.keyboard("{Escape}");
  expect(registries.ranIds()).toEqual(["paseo/agent.interrupt"]);
});

let setChatActive: (active: boolean) => void = noop;

function RetainedChat({ children }: { children: ReactNode }) {
  const [active, setActive] = useState(true);
  setChatActive = setActive;
  return <RetainedPanelActivity active={active}>{children}</RetainedPanelActivity>;
}

it("closes the fullscreen diagram for good when its chat leaves the screen", async () => {
  const registries = createRecordingCoreRegistries();
  await act(async () => {
    root.render(
      <CoreRegistriesProvider registries={registries}>
        <SafeAreaInsetsContext.Provider value={statusBarInsets}>
          <WindowLayoutProvider>
            <RetainedChat>
              <DiagramInRunningChat />
            </RetainedChat>
          </WindowLayoutProvider>
        </SafeAreaInsetsContext.Provider>
      </CoreRegistriesProvider>,
    );
  });

  const closeButton = page.getByTestId("mermaid-fullscreen-close");
  await expect.element(closeButton).toBeVisible();
  await act(async () => setChatActive(false));
  await expect.element(closeButton).not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  expect(registries.ranIds()).toEqual(["paseo/agent.interrupt"]);

  await act(async () => setChatActive(true));
  await expect.element(closeButton).not.toBeInTheDocument();
});
