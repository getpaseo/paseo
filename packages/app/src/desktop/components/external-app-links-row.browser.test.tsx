import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { SettingsCard } from "@/components/settings";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { ExternalAppLinksRow } from "./external-app-links-row";

vi.mock("expo-router/react-navigation", () => ({
  useFocusEffect: (callback: () => undefined | (() => void)) => {
    React.useEffect(() => callback(), [callback]);
  },
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  delete window.paseoDesktop;
});

function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nextProvider i18n={i18n}>
        <ToastProvider>
          <SettingsCard>
            <ExternalAppLinksRow />
          </SettingsCard>
        </ToastProvider>
      </I18nextProvider>,
    );
  });
}

describe("ExternalAppLinksRow", () => {
  it("lists remembered external schemes and resets them on click", async () => {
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

    mount();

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
  });
});
