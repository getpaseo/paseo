/**
 * @vitest-environment jsdom
 */
import React, { act, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Pressable, Text, View } from "react-native";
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

describe("plugin menu compact sheet context bridge & lifecycle", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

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
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("bridges plugin runtime context across the Gorhom portal and unmounts cleanly on dismiss", () => {
    const { toast, paseo } = createSheetFixtures();
    const observedMarkers: string[] = [];
    const itemsSpy = vi.fn(() => [
      {
        kind: "item" as const,
        id: "action",
        title: "Run action",
        icon: function PortalContextIcon() {
          const api = usePaseo() as unknown as { __marker?: string };
          if (api.__marker) observedMarkers.push(api.__marker);
          return <View />;
        },
        onPress: () => {
          toast.show("ran");
        },
      },
    ]);

    act(() => {
      root.render(
        <SheetTestShell>
          {/* Providers live INSIDE RetainedPanelActivity; PortalProbe sits OUTSIDE them. */}
          <PluginContextProviders queryClient={queryClient} toast={toast} paseo={paseo}>
            <DropdownMenu title="Workspace sheet" items={itemsSpy}>
              <Pressable testID="sheet-btn">
                <Text>Menu</Text>
              </Pressable>
            </DropdownMenu>
          </PluginContextProviders>
        </SheetTestShell>,
      );
    });

    // Closed: never evaluates items() and never mounts the bottom sheet.
    expect(itemsSpy).toHaveBeenCalledTimes(0);
    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });

    // Open: presents sheet once and renders bridged icon inside PortalProbe outside providers.
    const btn = container.querySelector('[data-testid="sheet-btn"]') as HTMLElement;
    act(() => btn.click());
    expect(itemsSpy).toHaveBeenCalledTimes(1);
    expect(sheetRecorder.stats.mounts).toBe(1);
    expect(sheetRecorder.stats.events).toEqual(["present"]);
    expect(container.textContent).toContain("Workspace sheet");
    expect(container.textContent).toContain("Run action");
    expect(observedMarkers).toContain("portal-verified");

    // Selecting the item invokes action and dismisses the sheet without calling items() while closing.
    const callsWhileOpen = itemsSpy.mock.calls.length;
    const item = Array.from(container.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("Run action"),
    ) as HTMLElement;
    act(() => item.click());
    expect(toast.show).toHaveBeenCalledWith("ran");
    expect(itemsSpy).toHaveBeenCalledTimes(callsWhileOpen);

    // Once Gorhom completes dismiss animation, the sheet unmounts cleanly.
    act(() => sheetRecorder.emitDismiss());
    expect(sheetRecorder.stats.unmounts).toBe(1);
  });
});
