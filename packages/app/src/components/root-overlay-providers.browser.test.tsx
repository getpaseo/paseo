import {
  PaseoApiProvider,
  PluginRpcProvider,
  PluginTranslationProvider,
  PluginTranslationRuntime,
  type PluginSubscribe,
} from "@getpaseo/plugin/client/host";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import type { AgentChatComposer } from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

// Gorhom's provider draws every sheet in a portal host of its own, above the app's tree. The shared
// passthrough draws sheets in place, which would hide a context missing from that host.
vi.mock("@gorhom/bottom-sheet", async () => {
  const { createGorhomSheetPassthrough } =
    await import("@/components/ui/isolated-bottom-sheet-modal/testing/gorhom-passthrough");
  const { Portal, PortalProvider } = await import("@gorhom/portal");
  const { forwardRef } = await import("react");
  const passthrough = await createGorhomSheetPassthrough(700);
  const InPlaceModal = passthrough.BottomSheetModal;
  const BottomSheetModal = forwardRef<never, { children?: ReactNode }>(({ children }, ref) => (
    <Portal hostName="sheets">
      <InPlaceModal ref={ref}>{children}</InPlaceModal>
    </Portal>
  ));
  return {
    ...passthrough,
    default: BottomSheetModal,
    BottomSheetModal,
    BottomSheetModalProvider: ({ children }: { children?: ReactNode }) => (
      <PortalProvider rootHostName="sheets">{children}</PortalProvider>
    ),
  };
});

import * as adaptiveModalSheetModule from "@/components/adaptive-modal-sheet";
import { RootOverlayProviders } from "@/components/root-overlay-providers";
import { CoreActionsProvider } from "@/core-actions";
import { queryClient as appQueryClient } from "@/data/query-client";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { AgentChat } from "@/plugins/react-native/agent-chat";
import { Modal } from "@/plugins/react-native/modal";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import { createTestIdleAgent } from "@/test/agent";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { PENDING_VIEWED_TIMELINE } from "@/test/viewed-timeline";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-modal-chat";
const AGENT_ID = "agent-modal-chat";
const NOOP = () => {};

const translations = new PluginTranslationRuntime({
  getLocale: () => "en",
  subscribe: () => NOOP,
});
const paseo = {} as PluginPaseoApi;
const rejectRpc = () => Promise.reject(new Error("no rpc in this test"));
const noSubscribe: PluginSubscribe = () =>
  Object.assign(() => undefined, { ready: Promise.resolve(), release: () => Promise.resolve() });

let container: HTMLDivElement;
let root: Root;
let hostRuntime: HostRuntimeStore;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  // Modal loads its sheet with a lazy `require`, which Metro resolves and Vite does not.
  vi.stubGlobal("require", () => adaptiveModalSheetModule);
  // A bottom sheet and a wide native dialog both draw in the root sheet host; only the sheet does
  // so in a browser.
  await page.viewport(390, 844);
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    features: { providersSnapshot: true },
    answers: { getProvidersSnapshot: () => new Promise(() => {}) },
  });
  hostRuntime = await connectHostRuntime({ serverId: SERVER_ID, client });
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client, 1);
  const agent = createTestIdleAgent({
    serverId: SERVER_ID,
    id: AGENT_ID,
    workspaceId: "ws-modal-chat",
    title: "Modal agent",
  });
  store.setAgents(SERVER_ID, new Map([[agent.id, agent]]));
  store.setViewedTimelineSync(SERVER_ID, PENDING_VIEWED_TIMELINE);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  hostRuntime.syncHosts([]);
  useSessionStore.getState().clearSession(SERVER_ID);
});

/** What the app puts above its root overlays. Nothing else may reach a sheet unbridged. */
function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={appQueryClient}>
      <HostRuntimeStoreProvider store={hostRuntime}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <ViewportProvider>
              <KeyboardShiftProvider>
                <RootOverlayProviders>{children}</RootOverlayProviders>
              </KeyboardShiftProvider>
            </ViewportProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </HostRuntimeStoreProvider>
    </QueryClientProvider>
  );
}

function PluginProviders({ children }: { children: ReactNode }) {
  const [queryClient] = React.useState(() => new QueryClient());
  return (
    <QueryClientProvider client={queryClient}>
      <PaseoApiProvider paseo={paseo}>
        <PluginRpcProvider invoke={rejectRpc} subscribe={noSubscribe}>
          <PluginTranslationProvider runtime={translations}>{children}</PluginTranslationProvider>
        </PluginRpcProvider>
      </PaseoApiProvider>
    </QueryClientProvider>
  );
}

it.each<AgentChatComposer>([{ controls: "all" }, { controls: "none" }])(
  "a plugin modal in the root sheet host opens an agent chat with composer %o",
  async (composer) => {
    await act(async () => {
      root.render(
        <AppProviders>
          <PluginProviders>
            <Modal title="Agent in a modal" open onOpenChange={NOOP}>
              <Modal.Content scrollable={false}>
                <AgentChat
                  hostId={SERVER_ID}
                  agentId={AGENT_ID}
                  composer={composer}
                  testID="chat"
                />
              </Modal.Content>
            </Modal>
          </PluginProviders>
        </AppProviders>,
      );
    });

    const chat = page.getByTestId("chat");
    await expect.element(chat.getByTestId("message-input-root")).toBeVisible();
    await expect.element(chat.getByTestId(`agent-chat-${AGENT_ID}`)).toBeVisible();
  },
);
