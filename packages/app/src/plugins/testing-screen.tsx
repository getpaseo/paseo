import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { vi } from "vitest";
import { page } from "vitest/browser";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { installTestPlugins, type TestPluginCatalogEntry } from "./testing";

export interface TestPluginScreen {
  render(node: ReactNode): void;
  close(): void;
}

/** A wide browser screen with one installed plugin and the providers its surfaces need. */
export async function openTestPluginScreen(
  entry: TestPluginCatalogEntry,
  host: string,
): Promise<TestPluginScreen> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // App sources compile against the classic JSX runtime, which expects React on the global.
  vi.stubGlobal("React", React);
  await page.viewport(1280, 900);
  const plugins = installTestPlugins([entry], host);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  return {
    render(node) {
      act(() =>
        root.render(
          <PortalProvider>
            <CoreRegistriesProvider>
              <ToastProvider>
                {node}
                <FloatingPanelPortalHost />
              </ToastProvider>
            </CoreRegistriesProvider>
          </PortalProvider>,
        ),
      );
    },
    close() {
      act(() => root.unmount());
      container.remove();
      plugins.clear();
      vi.unstubAllGlobals();
    },
  };
}
