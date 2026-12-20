import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import { createConnectedHostClient } from "@/test/connected-host";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { workspaceRef } from "@/workspace/ref";
import {
  useWorkspaceScriptActions,
  type WorkspaceScriptActions,
} from "./use-workspace-script-actions";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST_A = "srv-tunnels-a";
const HOST_B = "srv-tunnels-b";
const model = createTestWorkspaceScreenModel(workspaceRef(HOST_A, "ws"));
const queryClient = new QueryClient();

let root: Root | null = null;
let actions: WorkspaceScriptActions | null = null;

/** A host's client that lists one provider once `answer` is called, and says if it was asked. */
function tunnelHost(providerId: string) {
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
    asked: false,
    answer,
    client: createConnectedHostClient({
      serverId: providerId,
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

function Harness({ serverId, client }: { serverId: string; client: DaemonClient }) {
  actions = useWorkspaceScriptActions({
    operations: model.scripts,
    operationsState: model.scripts.getSnapshot(),
    client,
    serverId,
  });
  return null;
}

function render(serverId: string, client: DaemonClient) {
  root ??= createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <Harness serverId={serverId} client={client} />
          </ToastProvider>
        </QueryClientProvider>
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

function supportTunnels(serverId: string, client: DaemonClient) {
  useSessionStore.getState().initializeSession(serverId, client, 1);
  useSessionStore.getState().updateSessionServerInfo(serverId, {
    serverId,
    hostname: serverId,
    version: "0.22.0",
    features: { workspaceScriptTunnels: true },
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
    const hostA = tunnelHost("provider-a");
    const hostB = tunnelHost("provider-b");
    act(() => {
      supportTunnels(HOST_A, hostA.client);
      supportTunnels(HOST_B, hostB.client);
    });

    render(HOST_A, hostA.client);
    act(() => actions?.loadTunnelProviders());
    hostA.answer();
    await until(() => actions?.tunnelProvidersStatus === "ready");
    expect(providerIds()).toEqual(["provider-a"]);

    render(HOST_B, hostB.client);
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
