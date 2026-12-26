import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { PropsWithChildren } from "react";
import { expect, onTestFinished } from "vitest";
import { queryClient } from "@/data/query-client";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "./connected-host";

// For hook tests that take a host offline and back.

/**
 * A deferred host read whose start can be awaited before checking pending state, and whose
 * settlement is controlled by the test.
 */
export function createHeldRead<T>() {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let resolveRead!: (value: T) => void;
  let rejectRead!: (error: unknown) => void;
  const settled = new Promise<T>((resolve, reject) => {
    resolveRead = resolve;
    rejectRead = reject;
  });
  return {
    started,
    read: () => {
      markStarted();
      return settled;
    },
    resolve: (value: T) => resolveRead(value),
    reject: (error: unknown) => rejectRead(error),
  };
}

/**
 * A host this test can disconnect and reconnect, and `render` to run a hook against it. The hook
 * reads the app's query client, which the runtime repairs after a reconnect. Everything is torn
 * down when the test finishes.
 */
export async function connectReconnectingHost(input: {
  serverId: string;
  features?: ServerInfoStatusPayload["features"];
  answers?: Partial<DaemonClient>;
}) {
  const connection = createHostConnection();
  const client = createConnectedHostClient({ ...input, connection });
  const store = await connectHostRuntime({ serverId: input.serverId, client });
  // Also lists it in the registry, which views of every host read.
  await store.upsertConnectionFromListen({
    serverId: input.serverId,
    hostname: "host",
    listenAddress: "127.0.0.1:1",
  });
  await waitFor(() => expect(store.getSnapshot(input.serverId)?.connectionStatus).toBe("online"));

  function Providers({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={store}>{children}</HostRuntimeStoreProvider>
      </QueryClientProvider>
    );
  }

  const unmounts: (() => void)[] = [];
  onTestFinished(() => {
    for (const unmount of unmounts) unmount();
    store.dispose();
    queryClient.clear();
  });

  const isOnline = () => store.getSnapshot(input.serverId)?.connectionStatus === "online";

  return {
    /** Renders `read`; `renders` holds what it returned on every render, oldest first. */
    render<T>(read: () => T) {
      const renders: T[] = [];
      const view = renderHook(
        () => {
          const value = read();
          renders.push(value);
          return value;
        },
        { wrapper: Providers },
      );
      unmounts.push(view.unmount);
      return { result: view.result, renders, rerender: () => view.rerender() };
    },
    async disconnect() {
      act(() => connection.disconnect());
      await waitFor(() => expect(isOnline()).toBe(false));
      // Until whatever the disconnect started has answered, the screen still shows what it had.
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    },
    async reconnect() {
      act(() => connection.reconnect());
      await waitFor(() => expect(isOnline()).toBe(true));
    },
    /** Signs in again, as a new login does: the runtime drops its client for a new one. */
    async replaceClient(answers: Partial<DaemonClient>) {
      const replacement = createConnectedHostClient({ ...input, answers });
      await act(async () => {
        await store.upsertDirectConnection({
          serverId: input.serverId,
          endpoint: "127.0.0.1:1",
          existingClient: replacement,
        });
      });
      await waitFor(() => expect(store.getClient(input.serverId)).toBe(replacement));
      await waitFor(() => expect(isOnline()).toBe(true));
    },
  };
}
