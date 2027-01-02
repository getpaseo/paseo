/**
 * @vitest-environment jsdom
 */
import React, { act, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Platform, Pressable, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePaseo, type PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  PaseoApiProvider,
  PluginRpcProvider,
  PluginTranslationProvider,
  PluginTranslationRuntime,
  type PluginSubscribe,
} from "@getpaseo/plugin/client/host";
import type { ToastApi } from "@/components/toast-host";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { PortalProbe, sheetRecorder } from "@/test/recording-bottom-sheet";

vi.mock("@gorhom/portal", async () => (await import("@/test/recording-bottom-sheet")).portalModule);
vi.mock(
  "@gorhom/bottom-sheet",
  async () => (await import("@/test/recording-bottom-sheet")).bottomSheetModule,
);
vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () => true,
  };
});

import { DropdownMenu } from "./index";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

const translations = new PluginTranslationRuntime({
  getLocale: () => "en",
  subscribe: () => () => undefined,
});
const rejectRpc = () => Promise.reject(new Error("unused rpc"));
const noSubscribe: PluginSubscribe = () =>
  Object.assign(() => undefined, { ready: Promise.resolve(), release: () => Promise.resolve() });

function PluginContextProviders({
  queryClient,
  toast,
  paseo,
  children,
}: {
  queryClient: QueryClient;
  toast: ToastApi;
  paseo: PluginPaseoApi;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <PaseoApiProvider paseo={paseo}>
          <PluginRpcProvider invoke={rejectRpc} subscribe={noSubscribe}>
            <PluginTranslationProvider runtime={translations}>{children}</PluginTranslationProvider>
          </PluginRpcProvider>
        </PaseoApiProvider>
      </ToastApiProvider>
    </QueryClientProvider>
  );
}

function SheetTestShell({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <CoreRegistriesProvider>
          <RetainedPanelActivity active>{children}</RetainedPanelActivity>
          <PortalProbe />
        </CoreRegistriesProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
}

function createSheetFixtures() {
  const toast = {
    show: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  } as unknown as ToastApi;
  const paseo = { __marker: "portal-verified" } as unknown as PluginPaseoApi;
  return { toast, paseo };
}

describe("plugin menu compact sheet context bridge and close lifecycle", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  const originalPlatformOs = Platform.OS;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    sheetRecorder.reset();
  });

  afterEach(() => {
    Object.defineProperty(Platform, "OS", { value: originalPlatformOs, configurable: true });
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("bridges plugin runtime context across the Gorhom portal, keeps latest rows while closing, and unmounts on dismiss", () => {
    const { toast, paseo } = createSheetFixtures();
    const observedMarkers: string[] = [];
    let renameItem!: () => void;

    function Harness() {
      const [label, setLabel] = useState("Run action");
      renameItem = () => setLabel("Updated action");
      return (
        <DropdownMenu
          title="Workspace sheet"
          // oxlint-disable-next-line react-perf/jsx-no-new-function-as-prop -- Rebuilds title dynamically while open.
          items={() => [
            {
              kind: "item" as const,
              id: "action",
              title: label,
              icon: function PortalContextIcon() {
                const api = usePaseo() as unknown as { __marker?: string };
                if (api.__marker) observedMarkers.push(api.__marker);
                return <View />;
              },
              onPress: () => {
                toast.show(`ran:${label}`);
              },
            },
          ]}
        >
          <Pressable testID="sheet-btn">
            <Text>Menu</Text>
          </Pressable>
        </DropdownMenu>
      );
    }

    act(() => {
      root.render(
        <SheetTestShell>
          {/* Providers live INSIDE RetainedPanelActivity; PortalProbe sits OUTSIDE them. */}
          <PluginContextProviders queryClient={queryClient} toast={toast} paseo={paseo}>
            <Harness />
          </PluginContextProviders>
        </SheetTestShell>,
      );
    });

    // Closed: never mounts the bottom sheet.
    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });

    // Open: presents sheet once and renders bridged icon inside PortalProbe outside providers.
    const btn = container.querySelector('[data-testid="sheet-btn"]') as HTMLElement;
    act(() => btn.click());
    act(() => sheetRecorder.emitChange(0));
    expect(sheetRecorder.stats.mounts).toBe(1);
    expect(sheetRecorder.stats.events).toEqual(["present"]);
    expect(container.textContent).toContain("Workspace sheet");
    expect(container.textContent).toContain("Run action");
    expect(observedMarkers).toContain("portal-verified");

    // Rename row while open, then select it; closing animation must keep "Updated action", not revert to "Run action".
    act(() => renameItem());
    expect(container.textContent).toContain("Updated action");

    const item = Array.from(container.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("Updated action"),
    ) as HTMLElement;
    act(() => item.click());
    expect(toast.show).toHaveBeenCalledWith("ran:Updated action");
    expect(sheetRecorder.stats).toEqual({
      mounts: 1,
      unmounts: 0,
      events: ["present", "dismiss"],
    });

    // Once Gorhom completes dismiss animation, the sheet unmounts cleanly.
    act(() => sheetRecorder.emitDismiss());
    expect(sheetRecorder.stats.unmounts).toBe(1);
  });

  it("preserves the committed iOS selection handler even if the trigger unmounts during teardown grace", () => {
    vi.useFakeTimers();
    Object.defineProperty(Platform, "OS", { value: "ios", configurable: true });
    const { toast, paseo } = createSheetFixtures();
    const firstHandler = vi.fn();

    const items = vi.fn(() => [
      { kind: "item" as const, id: "pin", title: "Pin workspace", onPress: firstHandler },
    ]);

    act(() => {
      root.render(
        <SheetTestShell>
          <PluginContextProviders queryClient={queryClient} toast={toast} paseo={paseo}>
            <DropdownMenu title="iOS sheet" items={items}>
              <Pressable testID="ios-btn">
                <Text>Menu</Text>
              </Pressable>
            </DropdownMenu>
          </PluginContextProviders>
        </SheetTestShell>,
      );
    });

    const btn = container.querySelector('[data-testid="ios-btn"]') as HTMLElement;
    act(() => btn.click());
    const item = Array.from(container.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("Pin workspace"),
    ) as HTMLElement;

    // Tap the item on iOS (defers onSelect by 250ms), then immediately unmount the trigger row.
    act(() => item.click());
    expect(firstHandler).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <SheetTestShell>
          <PluginContextProviders queryClient={queryClient} toast={toast} paseo={paseo}>
            <View testID="gone" />
          </PluginContextProviders>
        </SheetTestShell>,
      );
    });

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(firstHandler).toHaveBeenCalledTimes(1);
  });
});
