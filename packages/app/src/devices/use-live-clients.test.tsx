/**
 * @vitest-environment jsdom
 */
import type { PropsWithChildren } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import { describe, expect, it, onTestFinished } from "vitest";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { releasable } from "@/test/releasable";
import { useEveryConnection } from "./use-live-clients";

const HOST_A_SESSION: DaemonSessionSummary = {
  sessionId: "sess_host_a",
  principalId: "owner",
  isCurrentSession: true,
  name: "Host A Laptop",
  platform: null,
  clientType: "browser",
  appVersion: "0.23.0",
  transport: "local",
  authMethod: "local_credential",
  connectedAt: "2026-12-26T00:00:00.000Z",
  permissions: ["access.manage", "daemon.manage"],
  socketCount: 1,
};

describe("useEveryConnection", () => {
  it("never leaks Host A's sessions onto offline Host B when serverId switches without unmounting", async () => {
    const observeConnectedClients: DaemonClient["observeConnectedClients"] = () => ({
      subscriptionId: "clients-a",
      ready: Promise.resolve({ subscriptionId: "clients-a", sessions: [HOST_A_SESSION] }),
      subscribe: () => () => {},
      ...releasable(),
    });
    const clientA = createConnectedHostClient({
      serverId: "host-a",
      features: { connectedClients: true },
      answers: { observeConnectedClients },
    });
    const store = await connectHostRuntime({ serverId: "host-a", client: clientA });
    onTestFinished(() => {
      store.dispose();
      useSessionStore.setState({ sessions: {} });
    });

    function Providers({ children }: PropsWithChildren) {
      return <HostRuntimeStoreProvider store={store}>{children}</HostRuntimeStoreProvider>;
    }

    const renders: ReturnType<typeof useEveryConnection>[] = [];
    const view = renderHook(
      ({ serverId }: { serverId: string }) => {
        const value = useEveryConnection(serverId, true);
        renders.push(value);
        return value;
      },
      { initialProps: { serverId: "host-a" }, wrapper: Providers },
    );

    await waitFor(() =>
      expect(view.result.current).toEqual({ status: "ready", sessions: [HOST_A_SESSION] }),
    );
    const rendersBeforeSwitch = renders.length;

    act(() => {
      view.rerender({ serverId: "host-b-offline" });
    });

    // Even on the very first render after switching serverId, Host A's sessions must not leak.
    for (const render of renders.slice(rendersBeforeSwitch)) {
      expect(render).toEqual({ status: "loading" });
    }
    view.unmount();
  });
});
