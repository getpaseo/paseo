import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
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

const FEATURES = { workspaceRecovery: true };

/** A host where every workspace is archived, and unarchiving one fails. */
function archivedWorkspacesClient(): DaemonClient {
  return createConnectedHostClient({
    serverId: SERVER_ID,
    features: FEATURES,
    answers: {
      inspectWorkspaceRecovery: async (workspaceId) => ({
        kind: "recoverable",
        workspaceId,
        workspaceName: workspaceId,
        action: "unarchive",
        branch: null,
      }),
      restoreWorkspace: async () => {
        throw new Error("could not unarchive");
      },
    },
  });
}

async function connectArchivedWorkspaces(): Promise<HostRuntimeStore> {
  const client = archivedWorkspacesClient();
  const store = await connectHostRuntime({ serverId: SERVER_ID, client });
  useSessionStore.getState().initializeSession(SERVER_ID, client, 1);
  useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "host",
    version: "0.23.0",
    features: FEATURES,
  });
  return store;
}

function Harness({ workspace }: { workspace: WorkspaceRef }) {
  recovery = useWorkspaceRecovery({ workspace, enabled: true });
  return null;
}

function render(store: HostRuntimeStore, workspace: WorkspaceRef) {
  root ??= createRoot(document.createElement("div"));
  act(() =>
    root?.render(
      <HostRuntimeStoreProvider store={store}>
        <QueryClientProvider client={queryClient}>
          <Harness workspace={workspace} />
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

describe("useWorkspaceRecovery rebound to another workspace", () => {
  it("shows one workspace's unarchive failure only on that workspace", async () => {
    const store = await connectArchivedWorkspaces();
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
