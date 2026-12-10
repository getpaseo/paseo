/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { useWorkspaceReadState } from "./use-workspace-read-state";

const SERVER_ID = "srv-read-state";

function makeWorkspace(overrides: Partial<WorkspaceDescriptor> = {}): WorkspaceDescriptor {
  return {
    id: "ws-1",
    projectId: "prj-1",
    projectDisplayName: "Project 1",
    projectRootPath: "/repo/prj-1",
    workspaceDirectory: "/repo/prj-1/ws-1",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "ws-1",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    ...overrides,
  };
}

describe("useWorkspaceReadState", () => {
  beforeEach(() => {
    act(() => {
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
        serverId: SERVER_ID,
        hostname: "test-host",
        version: "0.20.3",
        features: { workspaceMarkUnread: true },
      });
      seedSessionWorkspaces(SERVER_ID, new Map([["ws-1", makeWorkspace()]]));
    });
  });

  afterEach(() => {
    act(() => {
      useSessionStore.getState().clearSession(SERVER_ID);
    });
  });

  it("derives unread and attention actions from statusBucket without subscribing to workspace store updates", () => {
    let renders = 0;
    const { result, rerender } = renderHook(
      ({ statusBucket }: { statusBucket: "done" | "attention" | "failed" | "running" }) => {
        renders += 1;
        return useWorkspaceReadState({
          serverId: SERVER_ID,
          workspaceId: "ws-1",
          statusBucket,
        });
      },
      { initialProps: { statusBucket: "done" as "done" | "attention" | "failed" | "running" } },
    );

    expect(result.current.hasClearableAttention).toBe(false);
    expect(result.current.canMarkUnread).toBe(true);
    expect(renders).toBe(1);

    // Updating the workspace in session-store must not re-render rows via useWorkspaceReadState.
    act(() => {
      seedSessionWorkspaces(SERVER_ID, new Map([["ws-1", makeWorkspace({ status: "attention" })]]));
    });
    expect(renders).toBe(1);

    rerender({ statusBucket: "attention" });
    expect(result.current.hasClearableAttention).toBe(true);
    expect(result.current.canMarkUnread).toBe(false);

    rerender({ statusBucket: "failed" });
    expect(result.current.hasClearableAttention).toBe(true);
    expect(result.current.canMarkUnread).toBe(false);

    rerender({ statusBucket: "running" });
    expect(result.current.hasClearableAttention).toBe(false);
    expect(result.current.canMarkUnread).toBe(false);
  });
});
