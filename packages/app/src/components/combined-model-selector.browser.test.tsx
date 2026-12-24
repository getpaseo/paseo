import React, { act, type ReactNode } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { KeyboardRoot } from "@/keyboard";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { CombinedModelSelector } from "./combined-model-selector";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 1024, height: 800 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const GESTURE_ROOT_STYLE = { flex: 1 } as const;
const NOOP_TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };
const NOOP = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function labelledProviders(modelLabel: string): ProviderSelectorProvider[] {
  return [
    {
      id: "claude",
      label: "Devin",
      modelSelection: {
        kind: "models",
        rows: [
          {
            favoriteKey: "claude:fusion-model",
            provider: "claude",
            providerLabel: "Devin",
            modelId: "fusion-model",
            modelLabel,
          },
        ],
      },
    },
  ];
}

function AppProviders({ client, children }: { client: QueryClient; children: ReactNode }) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={client}>
        <ToastApiProvider api={NOOP_TOAST as never}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaProvider initialMetrics={SAFE_AREA}>{children}</SafeAreaProvider>
          </I18nextProvider>
        </ToastApiProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

function SheetProviders({ children }: { children: ReactNode }) {
  return (
    <ViewportProvider>
      <CoreRegistriesProvider>
        <KeyboardRoot>
          <PortalProvider>
            <BottomSheetModalProvider>
              {children}
              <PortalHost name="modal" />
            </BottomSheetModalProvider>
          </PortalProvider>
        </KeyboardRoot>
      </CoreRegistriesProvider>
    </ViewportProvider>
  );
}

function Selector({ modelLabel }: { modelLabel: string }) {
  return (
    <CombinedModelSelector
      providers={labelledProviders(modelLabel)}
      selectedProvider="claude"
      selectedModel="fusion-model"
      onSelect={NOOP}
      isLoading={false}
    />
  );
}

function mountAt(modelLabel: string, width: number) {
  container = document.createElement("div");
  container.style.cssText = `width:${width}px;height:80px;display:flex;flex-direction:column;`;
  document.body.appendChild(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(container);
  act(() =>
    root?.render(
      <AppProviders client={client}>
        <SheetProviders>
          <Selector modelLabel={modelLabel} />
        </SheetProviders>
      </AppProviders>,
    ),
  );
}

function findVisibleLabel(): HTMLElement | null {
  const trigger = document.querySelector<HTMLElement>('[data-testid="combined-model-selector"]');
  if (!trigger) return null;
  const leaves = Array.from(trigger.querySelectorAll<HTMLElement>("*")).filter(
    (el) => el.children.length === 0 && el.textContent?.startsWith("Fusion"),
  );
  return (
    leaves.find((el) => {
      let node: HTMLElement | null = el;
      while (node && node !== trigger) {
        const style = getComputedStyle(node);
        if (style.opacity === "0" || style.visibility === "hidden") return false;
        node = node.parentElement;
      }
      return true;
    }) ?? null
  );
}

describe("desktop model trigger truncation", () => {
  it("keeps the sidekick readable when a long paired model name truncates", async () => {
    await page.viewport(1024, 800);
    const shown: string[] = [];
    for (const sidekick of ["Haiku", "Opus"] as const) {
      mountAt(`Fusion (GPT-6.2 Astra High Thinking + Claude ${sidekick} 5.5 Medium)`, 260);
      await expect.poll(() => findVisibleLabel()?.textContent ?? "").not.toBe("");
      const label = findVisibleLabel()!;
      const text = label.textContent ?? "";
      expect(label.scrollWidth, `label clips its tail: ${text}`).toBeLessThanOrEqual(
        label.clientWidth + 1,
      );
      expect(text).toContain("…");
      shown.push(text);
      act(() => root?.unmount());
      container?.remove();
      root = null;
      container = null;
    }
    expect(shown[0]).toContain("Haiku");
    expect(shown[1]).toContain("Opus");
    expect(shown[0]).not.toBe(shown[1]);
  });
});
