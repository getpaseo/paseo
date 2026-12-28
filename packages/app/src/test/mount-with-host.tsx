import { act, useCallback, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { NavigationContainer } from "expo-router/react-navigation";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { expect, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig, ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ToastProvider } from "@/contexts/toast-context";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { queryClient } from "@/data/query-client";
import { DragProvider } from "@/dnd";
import { i18n } from "@/i18n/i18next";
import { createRealStack } from "@/navigation/route-location/testing";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "./connected-host";

// For browser tests of a settings surface that take its host offline and back.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const Stack = createRealStack();

function RouteShell({ children }: { children: ReactNode }) {
  const renderScreen = useCallback(() => <DragProvider>{children}</DragProvider>, [children]);
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={false}>
          <PortalProvider>
            <NavigationContainer>
              <Stack.Navigator>
                <Stack.Screen name="settings">{renderScreen}</Stack.Screen>
              </Stack.Navigator>
            </NavigationContainer>
          </PortalProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

export function byTestId(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) {
    throw new Error(`Missing testID: ${testID}`);
  }
  return found;
}

export function queryTestId(testID: string): HTMLElement | null {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  return found instanceof HTMLElement ? found : null;
}

export function isDisabled(element: HTMLElement): boolean {
  return (
    element.getAttribute("aria-disabled") === "true" ||
    (element instanceof HTMLButtonElement && element.disabled)
  );
}

/** Renders `element` as a settings screen of a host that can be disconnected. */
export async function mountWithHost(input: {
  serverId: string;
  features?: ServerInfoStatusPayload["features"];
  answers?: Partial<DaemonClient>;
  initialConfig?: MutableDaemonConfig;
  windowHeight?: number;
  element: ReactNode;
}) {
  await page.viewport(1280, input.windowHeight ?? 800);
  const connection = createHostConnection();
  const client = createConnectedHostClient({
    serverId: input.serverId,
    connection,
    features: input.features,
    answers: input.answers,
  });
  const store = await connectHostRuntime({ serverId: input.serverId, client });
  await store.upsertConnectionFromListen({
    serverId: input.serverId,
    hostname: "host",
    listenAddress: "127.0.0.1:1",
  });
  await expect.poll(() => store.getSnapshot(input.serverId)?.connectionStatus).toBe("online");
  onTestFinished(() => {
    store.dispose();
    useSessionStore.getState().clearSession(input.serverId);
    queryClient.clear();
  });

  useSessionStore.getState().updateSessionServerInfo(input.serverId, {
    serverId: input.serverId,
    hostname: "host",
    version: "0.23.0",
    features: input.features,
  });
  if (input.initialConfig) {
    queryClient.setQueryData(daemonConfigQueryKey(input.serverId), input.initialConfig);
  }

  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });
  act(() => {
    root.render(
      <HostRuntimeStoreProvider store={store}>
        <ActionRegistryProvider actions={actions} scopes={scopes}>
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <ToastProvider>
                <RouteShell>{input.element}</RouteShell>
              </ToastProvider>
            </I18nextProvider>
          </QueryClientProvider>
        </ActionRegistryProvider>
      </HostRuntimeStoreProvider>,
    );
  });

  return { connection, store, client };
}
