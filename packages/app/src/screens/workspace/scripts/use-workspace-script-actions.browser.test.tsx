import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { createConnectedHostClient } from "@/test/connected-host";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { workspaceRef } from "@/workspace/ref";
import {
  useWorkspaceScriptActions,
  type WorkspaceScriptActions,
} from "./use-workspace-script-actions";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST_A = "srv-tunnels-a";
const HOST_B = "srv-tunnels-b";
const FEATURES = { workspaceScriptTunnels: true };
const models = new Map(
  [HOST_A, HOST_B].map((serverId) => [
    serverId,
    createTestWorkspaceScreenModel(workspaceRef(serverId, "ws")),
  ]),
);
const queryClient = new QueryClient();

let root: Root | null = null;
let actions: WorkspaceScriptActions | null = null;

/** A host that lists one provider once `answer` is called, and says if it was asked. */
function tunnelHost(serverId: string, providerId: string) {
  const provider: TunnelProviderInfo = {
    id: providerId,
    pluginId: "tunnels",
    label: providerId,
    availability: { status: "available" },
  };
  let answer: () => void = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const host = {
    serverId,
    asked: false,
    answer,
    client: createConnectedHostClient({
      serverId,
      features: FEATURES,
      answers: {
        listTunnelProviders: async () => {
          host.asked = true;
          await answered;
          return { requestId: "list", providers: [provider] };
        },
      },
    }),
  };
  return host;
}

type TunnelHost = ReturnType<typeof tunnelHost>;

function Harness({ serverId, client }: TunnelHost) {
  const { scripts } = models.get(serverId)!;
  actions = useWorkspaceScriptActions({
    operations: scripts,
    operationsState: scripts.getSnapshot(),
    client,
    serverId,
    workspaceId: "ws",
  });
  return null;
}

function render(host: TunnelHost, runtime: HostRuntimeStore) {
  root ??= createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <I18nextProvider i18n={i18n}>
        <HostRuntimeStoreProvider store={runtime}>
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <Harness {...host} />
            </ToastProvider>
          </QueryClientProvider>
        </HostRuntimeStoreProvider>
      </I18nextProvider>,
    ),
  );
}

function providerIds(): string[] {
  return actions?.tunnelProviders.map((provider) => provider.id) ?? [];
}

async function until(expected: () => boolean) {
  await expect.poll(expected).toBe(true);
  await act(async () => {});
}

function openSession({ serverId, client }: TunnelHost) {
  useSessionStore.getState().initializeSession(serverId, client, 1);
  useSessionStore.getState().updateSessionServerInfo(serverId, {
    serverId,
    hostname: "host",
    version: "0.23.0",
    features: FEATURES,
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  actions = null;
  queryClient.clear();
  useSessionStore.getState().clearSession(HOST_A);
  useSessionStore.getState().clearSession(HOST_B);
});

describe("useWorkspaceScriptActions rebound to another host", () => {
  it("asks the new host only when its menu does, and never lists the old host's providers", async () => {
    const hostA = tunnelHost(HOST_A, "provider-a");
    const hostB = tunnelHost(HOST_B, "provider-b");
    const runtime = fakeHostRuntime({
      [hostA.serverId]: { client: hostA.client },
      [hostB.serverId]: { client: hostB.client },
    });
    act(() => {
      openSession(hostA);
      openSession(hostB);
    });

    render(hostA, runtime);
    act(() => actions?.loadTunnelProviders());
    hostA.answer();
    await until(() => actions?.tunnelProvidersStatus === "ready");
    expect(providerIds()).toEqual(["provider-a"]);

    render(hostB, runtime);
    await act(async () => {});
    expect(hostB.asked).toBe(false);
    expect(actions?.tunnelProvidersStatus).toBe("idle");
    expect(providerIds()).toEqual([]);

    act(() => actions?.loadTunnelProviders());
    await until(() => hostB.asked);
    expect(actions?.tunnelProvidersStatus).toBe("loading");
    expect(providerIds()).toEqual([]);

    hostB.answer();
    await until(() => actions?.tunnelProvidersStatus === "ready" && providerIds().length > 0);
    expect(providerIds()).toEqual(["provider-b"]);
  });
});
