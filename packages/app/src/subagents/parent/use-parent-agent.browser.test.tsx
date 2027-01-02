import React from "react";
import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { useParentAgentServerId } from "./use-parent-agent";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const CHILD_SERVER_ID = "server-1";
const REMOTE_SERVER_ID = "server-2";
const CHILD_AGENT_ID = "child-1";
const PARENT_AGENT_ID = "parent-1";
const CREATED_AT = new Date("2026-03-08T10:00:00.000Z");

function agent(input: {
  serverId: string;
  id: string;
  title: string | null;
  labels?: Record<string, string>;
}): Agent {
  return normalizeAgentSnapshot(
    {
      id: input.id,
      provider: "codex",
      cwd: "/work/app",
      model: null,
      createdAt: CREATED_AT.toISOString(),
      updatedAt: CREATED_AT.toISOString(),
      lastUserMessageAt: null,
      status: "idle",
      activeTurn: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: input.title,
      labels: input.labels ?? {},
    },
    input.serverId,
  );
}

function seedChild(labels?: Record<string, string>): void {
  useSessionStore.getState().initializeSession(CHILD_SERVER_ID, null);
  useSessionStore.getState().setAgents(
    CHILD_SERVER_ID,
    new Map([
      [
        CHILD_AGENT_ID,
        agent({
          serverId: CHILD_SERVER_ID,
          id: CHILD_AGENT_ID,
          title: "Write the release notes",
          labels,
        }),
      ],
    ]),
  );
}

interface Unmountable {
  unmount: () => void;
}

const mounted: Unmountable[] = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    entry.unmount();
  }
  useSessionStore.getState().clearSession(CHILD_SERVER_ID);
  vi.restoreAllMocks();
});

function parentServerId(): string {
  const hook = renderHook(() => useParentAgentServerId(CHILD_SERVER_ID, CHILD_AGENT_ID));
  mounted.push(hook);
  return hook.result.current;
}

describe("useParentAgentServerId", () => {
  it("names the host the parent runs on for a cross-host subagent", () => {
    seedChild({
      [PARENT_AGENT_ID_LABEL]: PARENT_AGENT_ID,
      [PARENT_SERVER_ID_LABEL]: REMOTE_SERVER_ID,
    });

    expect(parentServerId()).toBe(REMOTE_SERVER_ID);
  });

  it("names this host for a same-host subagent", () => {
    seedChild({ [PARENT_AGENT_ID_LABEL]: PARENT_AGENT_ID });

    expect(parentServerId()).toBe(CHILD_SERVER_ID);
  });

  it("names this host for a root agent", () => {
    seedChild();

    expect(parentServerId()).toBe(CHILD_SERVER_ID);
  });
});
