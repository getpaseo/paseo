import React, { act, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { NavigationContainer } from "expo-router/react-navigation";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ToastProvider } from "@/contexts/toast-context";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { queryClient } from "@/data/query-client";
import { i18n } from "@/i18n/i18next";
import { createRealStack } from "@/navigation/route-location/testing";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { HostToolsPage } from "./host-page";

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const Stack = createRealStack();

function ToolsRoute({ serverId }: { serverId: string }) {
  const renderScreen = useCallback(() => <HostToolsPage serverId={serverId} />, [serverId]);
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={false}>
          <PortalProvider>
            <NavigationContainer>
              <Stack.Navigator>
                <Stack.Screen name="tools">{renderScreen}</Stack.Screen>
              </Stack.Navigator>
            </NavigationContainer>
          </PortalProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let activeStore: HostRuntimeStore | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  activeStore?.dispose();
  queryClient.clear();
  root = null;
  container = null;
  activeStore = null;
});

function byTestId(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`Missing testID: ${testID}`);
  return found;
}

function setInputValue(element: HTMLElement, value: string) {
  const input =
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element
      : element.querySelector("input, textarea");
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
    throw new Error("Missing input element");
  }
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function inputValue(element: HTMLElement): string {
  const input =
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element
      : element.querySelector("input, textarea");
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
    throw new Error("Missing input element");
  }
  return input.value;
}

describe("draft retention across disconnect and reconnect", () => {
  it("preserves an open AppendSystemPromptRow draft through HostToolsPage across disconnect, disables Save offline, and saves on reconnect", async () => {
    await page.viewport(1280, 800);
    const serverId = "srv-prompt-draft";
    const initialConfig = {
      appendSystemPrompt: "Initial prompt",
      mcp: { injectIntoAgents: true },
      browserTools: { enabled: true },
    };
    const patchDaemonConfig = vi.fn(async (patch: { appendSystemPrompt?: string }) => ({
      requestId: "patch-1",
      config: { ...initialConfig, appendSystemPrompt: patch.appendSystemPrompt ?? "" },
    }));
    const connection = createHostConnection();
    const client = createConnectedHostClient({
      serverId,
      connection,
      answers: {
        patchDaemonConfig: patchDaemonConfig as never,
        getDaemonConfig: (async () => ({
          requestId: "cfg-1",
          config: initialConfig,
        })) as never,
      },
    });
    const store = await connectHostRuntime({ serverId, client });
    await store.upsertConnectionFromListen({
      serverId,
      hostname: "host",
      listenAddress: "127.0.0.1:1",
    });
    await expect.poll(() => store.getSnapshot(serverId)?.connectionStatus).toBe("online");
    activeStore = store;
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    queryClient.setQueryData(daemonConfigQueryKey(serverId), initialConfig);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <HostRuntimeStoreProvider store={store}>
          <ActionRegistryProvider actions={actions} scopes={scopes}>
            <QueryClientProvider client={queryClient}>
              <I18nextProvider i18n={i18n}>
                <ToastProvider>
                  <ToolsRoute serverId={serverId} />
                </ToastProvider>
              </I18nextProvider>
            </QueryClientProvider>
          </ActionRegistryProvider>
        </HostRuntimeStoreProvider>,
      );
    });

    await expect
      .poll(() => document.querySelector('[data-testid="host-page-append-system-prompt-edit"]'))
      .not.toBeNull();
    await act(async () => {
      byTestId("host-page-append-system-prompt-edit").click();
    });
    await expect
      .poll(() => document.querySelector('[data-testid="host-page-append-system-prompt-input"]'))
      .not.toBeNull();
    await act(async () => {
      setInputValue(byTestId("host-page-append-system-prompt-input"), "Unsaved prompt draft");
    });

    // Disconnect -> HostToolsPage keeps the editor mounted, draft kept, Save disabled.
    await act(async () => {
      connection.disconnect();
    });
    await expect
      .poll(() => byTestId("host-page-append-system-prompt-save").getAttribute("aria-disabled"))
      .toBe("true");
    expect(inputValue(byTestId("host-page-append-system-prompt-input"))).toBe(
      "Unsaved prompt draft",
    );
    expect(byTestId("host-page-append-system-prompt-offline").textContent).toContain(
      "Host is not connected",
    );

    // Reconnect -> same draft still visible and Save succeeds.
    await act(async () => {
      connection.reconnect();
    });
    await expect
      .poll(() => byTestId("host-page-append-system-prompt-save").getAttribute("aria-disabled"))
      .not.toBe("true");
    expect(inputValue(byTestId("host-page-append-system-prompt-input"))).toBe(
      "Unsaved prompt draft",
    );
    await act(async () => {
      byTestId("host-page-append-system-prompt-save").click();
    });
    expect(patchDaemonConfig).toHaveBeenCalledWith({ appendSystemPrompt: "Unsaved prompt draft" });
  });
});
