/** @vitest-environment jsdom */
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerEditingSession } from "@/composer/editing-session";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { useSessionStore } from "@/stores/session-store";
import {
  AgentCommandsProvider,
  useAgentCommandHints,
  type AgentSlashCommand,
  type CommandHints,
} from ".";
import { agentCommandsQueryKey } from "./cache";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "cmd-hints-server";
const WORKSPACE_ID = "cmd-hints-ws";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let runtime: HostRuntimeStore | null = null;
let queryClient: QueryClient | null = null;
let latestHints: CommandHints | null = null;

function Probe() {
  latestHints = useAgentCommandHints();
  return null;
}

function Harness({ agentId, tick }: { agentId: string; tick: number }) {
  const editingSession = useComposerEditingSession("chat");
  return (
    <AgentCommandsProvider
      serverId={SERVER_ID}
      agentId={agentId}
      workspaceId={WORKSPACE_ID}
      editingSession={editingSession}
      enabled
    >
      <Probe />
      <span data-tick={tick} />
    </AgentCommandsProvider>
  );
}

function renderHarness(agentId: string, tick: number) {
  if (!runtime || !queryClient) throw new Error("scene missing");
  const tree: ReactNode = (
    <HostRuntimeStoreProvider store={runtime}>
      <QueryClientProvider client={queryClient}>
        <Harness agentId={agentId} tick={tick} />
      </QueryClientProvider>
    </HostRuntimeStoreProvider>
  );
  if (!container) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(tree);
  });
}

beforeEach(async () => {
  latestHints = null;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const connection = createHostConnection();
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    connection,
    answers: {
      listCommands: async () => ({
        requestId: "req",
        agentId: "agent-1",
        commands: [],
        error: null,
      }),
    },
  });
  runtime = await connectHostRuntime({ serverId: SERVER_ID, client });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  runtime?.dispose();
  runtime = null;
  queryClient?.clear();
  queryClient = null;
  useSessionStore.getState().clearSession(SERVER_ID);
  vi.restoreAllMocks();
});

describe("AgentCommandsProvider command names cache", () => {
  it("preserves names reference across renders and warm switches without JSON serialization", () => {
    if (!queryClient) throw new Error("queryClient missing");
    const commandsA: AgentSlashCommand[] = [
      { name: "deploy", description: "Deploy", argumentHint: "" },
      { name: "review", description: "Review", argumentHint: "" },
    ];
    const commandsB: AgentSlashCommand[] = [
      { name: "ship", description: "Ship", argumentHint: "" },
    ];
    queryClient.setQueryData(
      agentCommandsQueryKey({ serverId: SERVER_ID, agentId: "agent-a" }),
      commandsA,
    );
    queryClient.setQueryData(
      agentCommandsQueryKey({ serverId: SERVER_ID, agentId: "agent-b" }),
      commandsB,
    );

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const parseSpy = vi.spyOn(JSON, "parse");

    renderHarness("agent-a", 1);
    const firstNamesA = latestHints?.names;
    expect(firstNamesA).toBeInstanceOf(Set);
    expect([...(firstNamesA ?? [])]).toEqual(["deploy", "review"]);

    // Parent re-render with the same commands reference reuses the cached Set.
    renderHarness("agent-a", 2);
    expect(latestHints?.names).toBe(firstNamesA);

    // Switching to agent-b updates names, and switching back reuses agent-a's cached Set.
    renderHarness("agent-b", 3);
    expect([...(latestHints?.names ?? [])]).toEqual(["ship"]);

    renderHarness("agent-a", 4);
    expect(latestHints?.names).toBe(firstNamesA);

    // AgentCommandsProvider no longer round-trips its command-name sets through JSON.
    const serializedCommandSets = stringifySpy.mock.calls.filter(([value]) => {
      if (!Array.isArray(value)) return false;
      return value.includes("deploy") || value.includes("review") || value.includes("ship");
    });
    const parsedCommandSets = parseSpy.mock.calls.filter(([text]) => {
      return typeof text === "string" && (text.includes("deploy") || text.includes("ship"));
    });
    expect(serializedCommandSets).toEqual([]);
    expect(parsedCommandSets).toEqual([]);
  });
});
