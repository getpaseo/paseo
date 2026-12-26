import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { useWorkspaceRecovery, type WorkspaceRecoveryController } from "./use-workspace-recovery";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-recovery";
const WORKSPACE_A = workspaceRef(SERVER_ID, "ws-a");
const WORKSPACE_B = workspaceRef(SERVER_ID, "ws-b");
const queryClient = new QueryClient();

let root: Root | null = null;
let runtimeStore: HostRuntimeStore | null = null;
let recovery: WorkspaceRecoveryController | null = null;

/** A host where every workspace is archived. */
function archivedWorkspacesClient(
  restoreWorkspace: DaemonClient["restoreWorkspace"],
): DaemonClient {
  return createConnectedHostClient({
    serverId: SERVER_ID,
    features: { workspaceRecovery: true },
    answers: {
      inspectWorkspaceRecovery: async (workspaceId) => ({
        kind: "recoverable",
        workspaceId,
        workspaceName: workspaceId,
        action: "unarchive",
        branch: null,
      }),
      restoreWorkspace,
    },
  });
}

function Harness({ workspace }: { workspace: WorkspaceRef }) {
  recovery = useWorkspaceRecovery({ workspace, enabled: true });
  return null;
}

function render(store: HostRuntimeStore, workspace: WorkspaceRef, toast?: ToastApi) {
  const harness = <Harness workspace={workspace} />;
  root ??= createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <HostRuntimeStoreProvider store={store}>
        <QueryClientProvider client={queryClient}>
          {toast ? <ToastApiProvider api={toast}>{harness}</ToastApiProvider> : harness}
        </QueryClientProvider>
      </HostRuntimeStoreProvider>,
    ),
  );
}

async function untilPhase(phase: string) {
  await expect
    .poll(async () => {
      await act(async () => {});
      return recovery?.state.kind === "recoverable" ? recovery.state.phase : recovery?.state.kind;
    })
    .toBe(phase);
}

afterEach(() => {
  act(() => root?.unmount());
  runtimeStore?.dispose();
  useSessionStore.getState().clearSession(SERVER_ID);
  queryClient.clear();
  root = null;
  runtimeStore = null;
  recovery = null;
});

describe("useWorkspaceRecovery", () => {
  it.each([{ result: undefined }, { result: { failedAgentCount: 1 } }])(
    "keeps workspace recovery successful and warns only for unrestored agents (%j)",
    async ({ result }) => {
      const client = archivedWorkspacesClient(async () => result);
      const store = await connectHostRuntime({ serverId: SERVER_ID, client });
      runtimeStore = store;
      const toast = {
        show: vi.fn<ToastApi["show"]>(() => () => {}),
        copied: vi.fn(),
        error: vi.fn(),
      };
      render(store, WORKSPACE_A, toast);
      await untilPhase("ready");
      act(() => recovery?.unarchive());
      await untilPhase("unarchiving");
      await untilPhase("ready");
      expect(toast.error).not.toHaveBeenCalled();
      if (result) {
        expect(toast.show).toHaveBeenCalledExactlyOnceWith(
          "Workspace restored. 1 agent couldn't be restored.",
          { variant: "warning" },
        );
      } else {
        expect(toast.show).not.toHaveBeenCalled();
      }
    },
  );

  it("shows one workspace's unarchive failure only on that workspace", async () => {
    const client = archivedWorkspacesClient(async () => {
      throw new Error("could not unarchive");
    });
    const store = await connectHostRuntime({ serverId: SERVER_ID, client });
    runtimeStore = store;

    render(store, WORKSPACE_A);
    await untilPhase("ready");
    act(() => recovery?.unarchive());
    await untilPhase("failed");

    render(store, WORKSPACE_B);
    await untilPhase("ready");
    expect(recovery?.state).toMatchObject({ error: null });

    render(store, WORKSPACE_A);
    await untilPhase("failed");
  });
});
