import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NavigationContext } from "expo-router/react-navigation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { SettingsCard } from "@/components/settings";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { ExternalAppLinksRow } from "./external-app-links-row";

function createTestNavigation() {
  let focused = true;
  const listeners = new Map<string, Set<() => void>>();

  const navigation = {
    isFocused: () => focused,
    addListener: (event: string, listener: () => void) => {
      let bucket = listeners.get(event);
      if (!bucket) {
        bucket = new Set();
        listeners.set(event, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket?.delete(listener);
      };
    },
  };

  return {
    navigation: navigation as never,
    blur() {
      focused = false;
      for (const listener of listeners.get("blur") ?? []) {
        listener();
      }
    },
    focus() {
      focused = true;
      for (const listener of listeners.get("focus") ?? []) {
        listener();
      }
    },
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  delete window.paseoDesktop;
});

function mount(navigation: ReturnType<typeof createTestNavigation>["navigation"]) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <NavigationContext.Provider value={navigation}>
        <I18nextProvider i18n={i18n}>
          <ToastProvider>
            <SettingsCard>
              <ExternalAppLinksRow />
            </SettingsCard>
          </ToastProvider>
        </I18nextProvider>
      </NavigationContext.Provider>,
    );
  });
}

describe("ExternalAppLinksRow", () => {
  it("lists remembered external schemes, resets them on click, and refreshes on return focus", async () => {
    let allowed = ["cursor:", "vscode:"];
    const listAllowedProtocols = vi.fn(async () => [...allowed]);
    const resetAllowedProtocols = vi.fn(async () => {
      allowed = [];
    });

    window.paseoDesktop = {
      opener: {
        openUrl: vi.fn(async () => undefined),
        listAllowedProtocols,
        resetAllowedProtocols,
      },
    };

    const nav = createTestNavigation();
    mount(nav.navigation);

    await vi.waitFor(() => {
      expect(container?.textContent).toContain("Always allowed: cursor:, vscode:");
    });

    const resetButton = container?.querySelector(
      '[data-testid="settings-external-app-links-reset"]',
    ) as HTMLElement | null;
    expect(resetButton).not.toBeNull();
    expect(resetButton?.getAttribute("aria-disabled")).not.toBe("true");

    await act(async () => {
      resetButton?.click();
    });

    expect(resetAllowedProtocols).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(container?.textContent).toContain("Ask before opening custom app links");
    });
    expect(resetButton?.getAttribute("aria-disabled")).toBe("true");

    // Simulate leaving Settings, approving a new scheme, and returning to Settings.
    act(() => {
      nav.blur();
    });
    allowed = ["zed:"];
    act(() => {
      nav.focus();
    });

    await vi.waitFor(() => {
      expect(container?.textContent).toContain("Always allowed: zed:");
    });
    expect(resetButton?.getAttribute("aria-disabled")).not.toBe("true");
    expect(listAllowedProtocols).toHaveBeenCalledTimes(2);
  });
});
