// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { requestPromptJump, takePromptJump, usePromptJumpRequests } from "./prompt-jump-requests";

describe("usePromptJumpRequests", () => {
  it("jumps once the timeline loads, and to requests filed while the chat is shown", () => {
    const jump = vi.fn();
    requestPromptJump({ serverId: "server-1", agentId: "agent-1", seq: 4 });
    const { rerender } = renderHook(
      ({ timelineEpoch }) =>
        usePromptJumpRequests({
          serverId: "server-1",
          agentId: "agent-1",
          timelineEpoch,
          historyReady: true,
          active: true,
          canJump: true,
          jump,
        }),
      { initialProps: { timelineEpoch: null as string | null } },
    );
    expect(jump).not.toHaveBeenCalled();

    rerender({ timelineEpoch: "epoch-1" });
    expect(jump).toHaveBeenCalledExactlyOnceWith(4);

    act(() => requestPromptJump({ serverId: "server-1", agentId: "other", seq: 9 }));
    act(() => requestPromptJump({ serverId: "server-1", agentId: "agent-1", seq: 7 }));
    expect(jump.mock.calls).toEqual([[4], [7]]);
    expect(takePromptJump("server-1", "other")).toBe(9);
  });

  it("drops the request when the chat cannot jump", () => {
    requestPromptJump({ serverId: "server-1", agentId: "agent-2", seq: 3 });
    const jump = vi.fn();
    renderHook(() =>
      usePromptJumpRequests({
        serverId: "server-1",
        agentId: "agent-2",
        timelineEpoch: "epoch-1",
        historyReady: true,
        active: true,
        canJump: false,
        jump,
      }),
    );
    expect(takePromptJump("server-1", "agent-2")).toBeUndefined();
    expect(jump).not.toHaveBeenCalled();
  });

  it("drops a request the chat did not take within a minute", () => {
    vi.useFakeTimers();
    try {
      requestPromptJump({ serverId: "server-1", agentId: "agent-3", seq: 5 });
      vi.advanceTimersByTime(60_000);
      expect(takePromptJump("server-1", "agent-3")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
