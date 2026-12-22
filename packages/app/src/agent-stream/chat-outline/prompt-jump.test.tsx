// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestPromptJump, usePromptJump } from "./prompt-jump";

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: unknown) => unknown) =>
    select({
      sessions: { host: { serverInfo: { features: { agentTimelinePromptIndex: true } } } },
    }),
}));

function openChat(agentId: string) {
  const jump = vi.fn();
  const { rerender } = renderHook(
    ({ ready }) => usePromptJump({ serverId: "host", agentId, ready, jump }),
    { initialProps: { ready: false } },
  );
  return { jump, load: () => rerender({ ready: true }) };
}

describe("usePromptJump", () => {
  afterEach(() => vi.useRealTimers());

  it("jumps once the requested chat has loaded, and again while it is shown", () => {
    requestPromptJump({ serverId: "host", agentId: "agent", seq: 4 });
    const other = openChat("other");
    other.load();
    const chat = openChat("agent");
    expect(chat.jump).not.toHaveBeenCalled();

    chat.load();
    act(() => requestPromptJump({ serverId: "host", agentId: "agent", seq: 7 }));
    expect(chat.jump.mock.calls).toEqual([[4], [7]]);
    expect(other.jump).not.toHaveBeenCalled();
  });

  it("does not jump a chat first shown a minute later", () => {
    vi.useFakeTimers();
    requestPromptJump({ serverId: "host", agentId: "agent", seq: 4 });
    vi.advanceTimersByTime(60_000);
    const chat = openChat("agent");
    chat.load();
    expect(chat.jump).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, Number.NaN])("rejects seq %s", (seq) => {
    expect(() => requestPromptJump({ serverId: "host", agentId: "agent", seq })).toThrow(
      "seq must be a non-negative integer.",
    );
  });
});
