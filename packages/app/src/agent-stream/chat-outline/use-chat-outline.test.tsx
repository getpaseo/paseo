// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamViewportHandle } from "../strategy";
import { useChatOutline } from "./use-chat-outline";

const runtime = vi.hoisted(() => ({
  isConnected: true,
  connectionListeners: new Set<() => void>(),
  listAgentTimelinePrompts: vi.fn(),
  fetchAgentTimeline: vi.fn(),
  prefetchAgentTimelinePage: vi.fn(),
  applyAgentTimelinePage: vi.fn(),
  subscribeAgentTimeline: vi.fn(() => {
    throw new Error("The outline must reuse the viewed timeline");
  }),
}));

vi.mock("@/runtime/host-runtime", async () => {
  const { useMemo, useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    runtime.connectionListeners.add(listener);
    return () => runtime.connectionListeners.delete(listener);
  };
  const isConnected = () => runtime.isConnected;
  return {
    getHostRuntimeStore: () => ({
      getClient: () => runtime,
      fetchAgentTimeline: runtime.fetchAgentTimeline,
      prefetchAgentTimelinePage: runtime.prefetchAgentTimelinePage,
      applyAgentTimelinePage: runtime.applyAgentTimelinePage,
    }),
    useHostRuntimeClient: (serverId: string) =>
      useMemo(
        () => ({
          listAgentTimelinePrompts: runtime.listAgentTimelinePrompts,
          subscribeAgentTimeline: runtime.subscribeAgentTimeline,
          serverId,
        }),
        [serverId],
      ),
    useHostRuntimeIsConnected: () => useSyncExternalStore(subscribe, isConnected),
  };
});

function setConnected(isConnected: boolean) {
  runtime.isConnected = isConnected;
  for (const listener of runtime.connectionListeners) listener();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function createOutlineViewport() {
  const scrollToMessage = vi.fn();
  const viewport: StreamViewportHandle = {
    scrollToBottom: vi.fn(),
    prepareForViewportChange: vi.fn(),
    holdRow: vi.fn(),
    collapseRow: vi.fn(),
    scrollToMessage,
  };
  return { viewportRef: { current: viewport }, scrollToMessage };
}

describe("useChatOutline", () => {
  beforeEach(() => {
    runtime.isConnected = true;
    runtime.listAgentTimelinePrompts.mockReset();
    runtime.fetchAgentTimeline.mockReset();
    runtime.prefetchAgentTimelinePage.mockReset();
    runtime.applyAgentTimelinePage.mockReset();
    runtime.subscribeAgentTimeline.mockClear();
  });

  it("waits for a served timeline before requesting its prompt index", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({ epoch: "epoch-1", prompts: [] });
    const viewportRef = createRef<StreamViewportHandle>();
    const { rerender } = renderHook(
      ({ agentId, timelineEpoch }) =>
        useChatOutline({
          agentId,
          serverId: "server-1",
          timelineEpoch,
          tail: [],
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { agentId: "draft_msg_1", timelineEpoch: null as string | null } },
    );

    expect(runtime.listAgentTimelinePrompts).not.toHaveBeenCalled();

    rerender({ agentId: "agent-1", timelineEpoch: "epoch-1" });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1));
    expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledWith("agent-1");
  });

  it("drops a late prompt index after the authoritative timeline epoch changes", async () => {
    const first = deferred<{ epoch: string; prompts: [] }>();
    const second = deferred<{
      epoch: string;
      prompts: Array<{ seq: number; timestamp: string; preview: string }>;
    }>();
    runtime.listAgentTimelinePrompts
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const viewportRef = createRef<StreamViewportHandle>();
    const { result, rerender } = renderHook(
      ({ timelineEpoch }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch,
          tail: [],
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { timelineEpoch: "epoch-1" } },
    );
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1));

    rerender({ timelineEpoch: "epoch-2" });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(2));
    await act(async () => first.resolve({ epoch: "epoch-1", prompts: [] }));
    expect(result.current.prompts).toEqual([]);

    await act(async () =>
      second.resolve({
        epoch: "epoch-2",
        prompts: [{ seq: 2, timestamp: new Date(2).toISOString(), preview: "current prompt" }],
      }),
    );
    await waitFor(() => {
      expect(result.current.prompts).toHaveLength(1);
    });
    expect(result.current.prompts[0]?.seq).toBe(2);
  });

  it("refreshes from viewed user messages without another stream and keeps the newest index", async () => {
    const older = deferred<{
      epoch: string;
      prompts: Array<{ seq: number; timestamp: string; preview: string }>;
    }>();
    const newer = deferred<{
      epoch: string;
      prompts: Array<{ seq: number; timestamp: string; preview: string }>;
    }>();
    runtime.listAgentTimelinePrompts
      .mockResolvedValueOnce({ epoch: "epoch-1", prompts: [] })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const viewportRef = createRef<StreamViewportHandle>();
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { tail: [] as import("@/types/stream").StreamItem[] } },
    );
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1));
    const loadedPrompt = (seq: number): import("@/types/stream").StreamItem => ({
      id: `prompt-${seq}`,
      kind: "user_message",
      text: "live prompt",
      timestamp: new Date(seq),
      timelineCursor: { epoch: "epoch-1", seq, anchorSeq: seq },
    });
    rerender({ tail: [loadedPrompt(2)] });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(2));
    rerender({ tail: [loadedPrompt(2), loadedPrompt(3)] });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(3));
    await act(async () =>
      newer.resolve({
        epoch: "epoch-1",
        prompts: [{ seq: 3, timestamp: new Date(3).toISOString(), preview: "newer" }],
      }),
    );
    await act(async () =>
      older.resolve({
        epoch: "epoch-1",
        prompts: [{ seq: 2, timestamp: new Date(2).toISOString(), preview: "older" }],
      }),
    );

    expect(result.current.prompts.map((prompt) => prompt.seq)).toEqual([3]);
    expect(runtime.subscribeAgentTimeline).not.toHaveBeenCalled();
  });

  it("refreshes after reconnect catch-up and visibility changes without reacting to assistant chunks", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "Unloaded prompt" }],
    });
    const viewportRef = createRef<StreamViewportHandle>();
    const { result, rerender } = renderHook(
      ({ enabled, head, timelineEpoch }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          tail: [],
          head,
          timelineEpoch,
          enabled,
          viewportRef,
          mountedHistoryMessageIds: new Set(),
          onJumpError: vi.fn(),
        }),
      {
        initialProps: {
          enabled: true,
          head: [] as import("@/types/stream").StreamItem[],
          timelineEpoch: "epoch-1",
        },
      },
    );
    await waitFor(() => expect(result.current.prompts[0]?.preview).toBe("Unloaded prompt"));
    rerender({
      enabled: true,
      head: [
        {
          id: "assistant",
          kind: "assistant_message",
          text: "chunk",
          timestamp: new Date(),
          timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
        },
      ],
      timelineEpoch: "epoch-1",
    });
    expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1);
    rerender({ enabled: false, head: [], timelineEpoch: "epoch-1" });
    expect(result.current.prompts).toEqual([]);
    // The viewed model publishes the catch-up from the reconnected transport.
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-2",
      prompts: [{ seq: 1, timestamp: new Date(2).toISOString(), preview: "Replaced conversation" }],
    });
    rerender({
      enabled: true,
      head: [
        {
          id: "reconnected-user",
          kind: "user_message",
          text: "Replaced conversation",
          timestamp: new Date(2),
          timelineCursor: { epoch: "epoch-2", seq: 1, anchorSeq: 1 },
        },
      ],
      timelineEpoch: "epoch-2",
    });
    await waitFor(() => expect(result.current.prompts[0]?.preview).toBe("Replaced conversation"));
    expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(2);
    expect(runtime.subscribeAgentTimeline).not.toHaveBeenCalled();
  });

  it("loads prompts for a cached thread once the host connection comes up", async () => {
    runtime.isConnected = false;
    runtime.listAgentTimelinePrompts.mockImplementation(async () => {
      if (!runtime.isConnected) throw new Error("Transport not connected");
      return {
        epoch: "epoch-1",
        prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "cached prompt" }],
      };
    });
    const cachedTail = [
      {
        id: "cached-prompt",
        kind: "user_message" as const,
        text: "cached prompt",
        timestamp: new Date(1),
        timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
      },
    ];
    const viewportRef = createRef<StreamViewportHandle>();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: cachedTail,
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );
    await act(async () => undefined);
    expect(result.current.prompts).toEqual([]);

    act(() => setConnected(true));

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
  });

  it("keeps a loaded index across a reconnect without requesting it again", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "loaded prompt" }],
    });
    const viewportRef = createRef<StreamViewportHandle>();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );
    await waitFor(() => expect(result.current.prompts).toHaveLength(1));

    act(() => setConnected(false));
    act(() => setConnected(true));

    expect(result.current.prompts).toHaveLength(1);
    expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1);
  });

  it("reports a failed unloaded prompt jump", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    runtime.fetchAgentTimeline.mockRejectedValue(new Error("disconnected"));
    const onJumpError = vi.fn();
    const viewportRef = createRef<StreamViewportHandle>();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError,
      }),
    );
    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => result.current.jumpToPrompt(1));

    await waitFor(() => expect(onJumpError).toHaveBeenCalledOnce());
  });

  it("reveals an already-loaded older prompt before scrolling to it", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    const scrollToMessage = vi.fn();
    const revealLoadedMessage = vi.fn(() => true);
    const viewport: StreamViewportHandle = {
      scrollToBottom: vi.fn(),
      prepareForViewportChange: vi.fn(),
      holdRow: vi.fn(),
      collapseRow: vi.fn(),
      scrollToMessage,
    };
    const viewportRef = { current: viewport };
    const tail = [
      {
        id: "older-prompt",
        kind: "user_message" as const,
        text: "prompt",
        timestamp: new Date(1),
        timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
      },
    ];
    const { result, rerender } = renderHook(
      ({ mountedHistoryMessageIds }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
          mountedHistoryMessageIds,
          revealLoadedMessage,
        }),
      { initialProps: { mountedHistoryMessageIds: new Set<string>() } },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => result.current.jumpToPrompt(1));
    expect(revealLoadedMessage).toHaveBeenCalledWith("older-prompt");
    expect(scrollToMessage).not.toHaveBeenCalled();

    rerender({ mountedHistoryMessageIds: new Set(["older-prompt"]) });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("older-prompt"));
  });

  it("reveals a fetched prompt that lands outside the mounted history window", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    const fetch = deferred<void>();
    runtime.fetchAgentTimeline.mockReturnValue(fetch.promise);
    const scrollToMessage = vi.fn();
    const revealLoadedMessage = vi.fn(() => true);
    const viewportRef = {
      current: {
        scrollToBottom: vi.fn(),
        prepareForViewportChange: vi.fn(),
        holdRow: vi.fn(),
        collapseRow: vi.fn(),
        scrollToMessage,
      },
    };
    const fetchedPrompt = {
      id: "fetched-prompt",
      kind: "user_message" as const,
      text: "prompt",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ tail, mountedHistoryMessageIds }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
          mountedHistoryMessageIds,
          revealLoadedMessage,
        }),
      {
        initialProps: {
          tail: [] as (typeof fetchedPrompt)[],
          mountedHistoryMessageIds: new Set<string>(),
        },
      },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => result.current.jumpToPrompt(1));
    await waitFor(() => expect(runtime.fetchAgentTimeline).toHaveBeenCalledOnce());

    rerender({ tail: [fetchedPrompt], mountedHistoryMessageIds: new Set<string>() });
    await waitFor(() => expect(revealLoadedMessage).toHaveBeenCalledWith(fetchedPrompt.id));
    expect(scrollToMessage).not.toHaveBeenCalled();

    rerender({ tail: [fetchedPrompt], mountedHistoryMessageIds: new Set([fetchedPrompt.id]) });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledOnce());
    expect(scrollToMessage).toHaveBeenCalledWith(fetchedPrompt.id);
    await act(async () => fetch.resolve());
  });

  it("jumps directly to a loaded prompt in the live head", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 2, timestamp: new Date(2).toISOString(), preview: "prompt" }],
    });
    const scrollToMessage = vi.fn();
    const viewport: StreamViewportHandle = {
      scrollToBottom: vi.fn(),
      prepareForViewportChange: vi.fn(),
      holdRow: vi.fn(),
      collapseRow: vi.fn(),
      scrollToMessage,
    };
    const livePrompt = {
      id: "live-prompt",
      kind: "user_message" as const,
      text: "prompt",
      timestamp: new Date(2),
      timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
    };
    const revealLoadedMessage = vi.fn();
    revealLoadedMessage.mockReturnValue(false);
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [livePrompt],
        enabled: true,
        viewportRef: { current: viewport },
        onJumpError: vi.fn(),
        mountedHistoryMessageIds: new Set<string>(),
        revealLoadedMessage,
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => result.current.jumpToPrompt(2));
    expect(scrollToMessage).toHaveBeenCalledWith("live-prompt");
  });

  it("reports hasPendingJumpTarget only on the commit where the fetched target is present and not yet scrolled", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    const fetch = deferred<void>();
    runtime.fetchAgentTimeline.mockReturnValue(fetch.promise);
    const seen: Array<{ hasTarget: boolean; scrolled: number }> = [];
    const scrollToMessage = vi.fn();
    const viewportRef = {
      current: {
        scrollToBottom: vi.fn(),
        prepareForViewportChange: vi.fn(),
        holdRow: vi.fn(),
        collapseRow: vi.fn(),
        scrollToMessage,
      },
    };
    const fetchedPrompt = {
      id: "fetched-prompt",
      kind: "user_message" as const,
      text: "prompt",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ tail }) => {
        const outline = useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        });
        seen.push({
          hasTarget: outline.hasPendingJumpTarget,
          scrolled: scrollToMessage.mock.calls.length,
        });
        return outline;
      },
      { initialProps: { tail: [] as (typeof fetchedPrompt)[] } },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    seen.length = 0;

    act(() => result.current.jumpToPrompt(1));
    expect(result.current.hasPendingJumpTarget).toBe(false);

    rerender({ tail: [fetchedPrompt] });
    expect(seen.some((entry) => entry.hasTarget && entry.scrolled === 0)).toBe(true);
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("fetched-prompt"));
    expect(result.current.hasPendingJumpTarget).toBe(false);
    await act(async () => fetch.resolve());
  });

  it("clears pendingJump if an unmounted loaded target cannot be revealed", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    const fetch = deferred<void>();
    runtime.fetchAgentTimeline.mockReturnValue(fetch.promise);
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const revealLoadedMessage = vi.fn(() => false);
    const fetchedPrompt = {
      id: "unrevealable-prompt",
      kind: "user_message" as const,
      text: "prompt",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          mountedHistoryMessageIds: new Set<string>(),
          revealLoadedMessage,
          onJumpError: vi.fn(),
        }),
      { initialProps: { tail: [] as (typeof fetchedPrompt)[] } },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => result.current.jumpToPrompt(1));
    rerender({ tail: [fetchedPrompt] });

    await waitFor(() => expect(revealLoadedMessage).toHaveBeenCalledWith("unrevealable-prompt"));
    expect(result.current.hasPendingJumpTarget).toBe(false);
    expect(scrollToMessage).not.toHaveBeenCalled();
    await act(async () => fetch.resolve());
  });

  it("ignores stale-epoch items with the same seq in jumpToPrompt", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-2",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "current prompt" }],
    });
    runtime.fetchAgentTimeline.mockResolvedValue(undefined);
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const revealLoadedMessage = vi.fn(() => true);
    const stalePrompt = {
      id: "stale-prompt",
      kind: "user_message" as const,
      text: "stale",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-2",
        tail: [stalePrompt],
        head: [],
        enabled: true,
        viewportRef,
        mountedHistoryMessageIds: new Set<string>(),
        revealLoadedMessage,
        onJumpError: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => result.current.jumpToPrompt(1));

    expect(revealLoadedMessage).not.toHaveBeenCalled();
    expect(scrollToMessage).not.toHaveBeenCalled();
    await waitFor(() => expect(runtime.fetchAgentTimeline).toHaveBeenCalledOnce());
  });

  it("skips prefetch when a prompt is already loaded for the current epoch", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [
        { seq: 1, timestamp: new Date(1).toISOString(), preview: "tail prompt" },
        { seq: 2, timestamp: new Date(2).toISOString(), preview: "head prompt" },
      ],
    });
    const { viewportRef } = createOutlineViewport();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [
          {
            id: "tail-1",
            kind: "user_message",
            text: "tail",
            timestamp: new Date(1),
            timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
          },
        ],
        head: [
          {
            id: "head-2",
            kind: "user_message",
            text: "head",
            timestamp: new Date(2),
            timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
          },
        ],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(2));
    act(() => {
      result.current.prefetchPromptJump(1);
      result.current.prefetchPromptJump(2);
    });
    expect(runtime.prefetchAgentTimelinePage).not.toHaveBeenCalled();
  });

  it("buffers a prefetched page without mutating the store and applies it on click", async () => {
    const page1 = { agentId: "agent-1", seq: 1 };
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" }],
    });
    runtime.prefetchAgentTimelinePage.mockResolvedValue(page1);
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const loadedPrompt = {
      id: "prompt-1",
      kind: "user_message" as const,
      text: "p1",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { tail: [] as (typeof loadedPrompt)[] } },
    );
    // Real applyAgentTimelinePage updates useSessionStore synchronously before React commits.
    runtime.applyAgentTimelinePage.mockImplementation(() => {
      rerender({ tail: [loadedPrompt] });
      return "applied";
    });

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => {
      result.current.prefetchPromptJump(1);
      result.current.prefetchPromptJump(1);
    });
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(1);
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledWith("server-1", "agent-1", {
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 2 },
      limit: 12,
      projection: "projected",
      wholeTurns: true,
      mergeWindow: true,
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();

    // Re-prefetching a buffered page reuses the buffer without another RPC.
    await act(async () => {
      result.current.prefetchPromptJump(1);
    });
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.jumpToPrompt(1);
    });
    expect(runtime.applyAgentTimelinePage).toHaveBeenCalledWith("server-1", "agent-1", page1);
    expect(runtime.fetchAgentTimeline).not.toHaveBeenCalled();
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("prompt-1"));
  });

  it("joins an in-flight prefetch on click with a single RPC", async () => {
    const inflight = deferred<{ agentId: string; seq: number }>();
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 10, timestamp: new Date(10).toISOString(), preview: "p10" }],
    });
    runtime.prefetchAgentTimelinePage.mockReturnValue(inflight.promise);
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const loadedPrompt = {
      id: "prompt-10",
      kind: "user_message" as const,
      text: "p10",
      timestamp: new Date(10),
      timelineCursor: { epoch: "epoch-1", seq: 10, anchorSeq: 10 },
    };
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { tail: [] as (typeof loadedPrompt)[] } },
    );
    runtime.applyAgentTimelinePage.mockImplementation(() => {
      rerender({ tail: [loadedPrompt] });
      return "applied";
    });

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.prefetchPromptJump(10);
      result.current.jumpToPrompt(10);
    });
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(1);
    expect(runtime.fetchAgentTimeline).not.toHaveBeenCalled();

    const page10 = { agentId: "agent-1", seq: 10 };
    await act(async () => {
      inflight.resolve(page10);
    });
    expect(runtime.applyAgentTimelinePage).toHaveBeenCalledWith("server-1", "agent-1", page10);
    expect(runtime.fetchAgentTimeline).not.toHaveBeenCalled();
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("prompt-10"));
  });

  it("evicts the least recently used entry when buffering more than 4 pages", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [1, 2, 3, 4, 5].map((seq) => ({
        seq,
        timestamp: new Date(seq).toISOString(),
        preview: `p${seq}`,
      })),
    });
    runtime.prefetchAgentTimelinePage.mockImplementation(async (_s, _a, req) => ({
      agentId: "agent-1",
      seq: req.cursor.seq - 1,
    }));
    runtime.applyAgentTimelinePage.mockReturnValue("applied");
    const { viewportRef } = createOutlineViewport();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(5));
    await act(async () => {
      result.current.prefetchPromptJump(1);
      result.current.prefetchPromptJump(2);
      result.current.prefetchPromptJump(3);
      result.current.prefetchPromptJump(4);
    });
    // Touch 1 so 2 becomes the least recently used entry.
    await act(async () => {
      result.current.prefetchPromptJump(1);
      result.current.prefetchPromptJump(5);
    });
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(5);

    // 1 should still be buffered; 2 should have been evicted.
    await act(async () => {
      result.current.prefetchPromptJump(1);
    });
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(5);

    await act(async () => {
      result.current.prefetchPromptJump(2);
    });
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(6);
  });

  it("isolates clicking prompt B while prompt A's prefetch is still in flight", async () => {
    const inflightA = deferred<{ agentId: string; seq: number }>();
    const fetchB = deferred<void>();
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [
        { seq: 1, timestamp: new Date(1).toISOString(), preview: "A" },
        { seq: 2, timestamp: new Date(2).toISOString(), preview: "B" },
      ],
    });
    runtime.prefetchAgentTimelinePage.mockReturnValue(inflightA.promise);
    runtime.fetchAgentTimeline.mockReturnValue(fetchB.promise);
    runtime.applyAgentTimelinePage.mockReturnValue("applied");
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const promptB = {
      id: "prompt-2",
      kind: "user_message" as const,
      text: "B",
      timestamp: new Date(2),
      timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
    };
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { tail: [] as (typeof promptB)[] } },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(2));
    act(() => {
      result.current.prefetchPromptJump(1);
      result.current.jumpToPrompt(2);
    });
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(1);

    // A resolves while B is in flight: buffer A only, do not apply or touch B.
    const pageA = { agentId: "agent-1", seq: 1 };
    await act(async () => {
      inflightA.resolve(pageA);
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();

    rerender({ tail: [promptB] });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("prompt-2"));
    await act(async () => fetchB.resolve());

    // Later clicking A hits the LRU buffer directly.
    act(() => {
      result.current.jumpToPrompt(1);
    });
    expect(runtime.applyAgentTimelinePage).toHaveBeenCalledWith("server-1", "agent-1", pageA);
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(1);
  });

  it("falls back to a live fetch when applying a prefetched page reports stale", async () => {
    const stalePage = { agentId: "agent-1", seq: 1 };
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" }],
    });
    runtime.prefetchAgentTimelinePage.mockResolvedValue(stalePage);
    runtime.applyAgentTimelinePage.mockReturnValue("stale");
    runtime.fetchAgentTimeline.mockResolvedValue({ agentId: "agent-1", seq: 1, fresh: true });
    const { viewportRef } = createOutlineViewport();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => {
      result.current.prefetchPromptJump(1);
    });
    await act(async () => {
      result.current.jumpToPrompt(1);
    });
    expect(runtime.applyAgentTimelinePage).toHaveBeenCalledWith("server-1", "agent-1", stalePage);
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(1);
  });

  it("clears buffered and in-flight prefetches on chat, epoch, rewind changes, and unmount", async () => {
    const latePage = deferred<{ agentId: string; seq: number }>();
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" }],
    });
    runtime.prefetchAgentTimelinePage.mockReturnValueOnce(latePage.promise);
    runtime.applyAgentTimelinePage.mockReturnValue("applied");
    const { viewportRef } = createOutlineViewport();
    const { result, rerender, unmount } = renderHook(
      ({ serverId, agentId, timelineEpoch, rewindSeq }) =>
        useChatOutline({
          agentId,
          serverId,
          timelineEpoch,
          rewindSeq,
          tail: [],
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      {
        initialProps: {
          serverId: "server-1",
          agentId: "agent-1",
          timelineEpoch: "epoch-1" as string | null,
          rewindSeq: null as number | null,
        },
      },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.prefetchPromptJump(1);
    });
    expect(runtime.prefetchAgentTimelinePage).toHaveBeenCalledTimes(1);

    // Rewind clears buffer and ignores late promise resolution from prior rewindSeq.
    rerender({
      serverId: "server-1",
      agentId: "agent-1",
      timelineEpoch: "epoch-1",
      rewindSeq: 12,
    });
    await act(async () => {
      latePage.resolve({ agentId: "agent-1", seq: 1 });
    });
    runtime.fetchAgentTimeline.mockResolvedValue(undefined);
    act(() => {
      result.current.jumpToPrompt(1);
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(1);

    // Changing agentId, serverId, and timelineEpoch each clears buffered pages.
    runtime.prefetchAgentTimelinePage.mockResolvedValue({ agentId: "agent-1", seq: 1 });
    await act(async () => {
      result.current.prefetchPromptJump(1);
    });
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-2",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" }],
    });
    rerender({
      serverId: "server-1",
      agentId: "agent-1",
      timelineEpoch: "epoch-2",
      rewindSeq: 12,
    });
    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.jumpToPrompt(1);
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(2);

    // Changing serverId clears buffered pages.
    runtime.prefetchAgentTimelinePage.mockResolvedValue({ agentId: "agent-1", seq: 1 });
    await act(async () => {
      result.current.prefetchPromptJump(1);
    });
    rerender({
      serverId: "server-2",
      agentId: "agent-1",
      timelineEpoch: "epoch-2",
      rewindSeq: 12,
    });
    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.jumpToPrompt(1);
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(3);

    // Changing agentId clears buffered pages.
    runtime.prefetchAgentTimelinePage.mockResolvedValue({ agentId: "agent-2", seq: 1 });
    await act(async () => {
      result.current.prefetchPromptJump(1);
    });
    rerender({
      serverId: "server-2",
      agentId: "agent-2",
      timelineEpoch: "epoch-2",
      rewindSeq: 12,
    });
    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.jumpToPrompt(1);
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(4);

    // Unmount discards a joined in-flight jump without applying or starting a fallback fetch.
    const afterUnmount = deferred<{ agentId: string; seq: number }>();
    runtime.prefetchAgentTimelinePage.mockReturnValueOnce(afterUnmount.promise);
    const fetchesBeforeUnmount = runtime.fetchAgentTimeline.mock.calls.length;
    act(() => {
      result.current.prefetchPromptJump(1);
      result.current.jumpToPrompt(1);
    });
    unmount();
    await act(async () => {
      afterUnmount.resolve({ agentId: "agent-2", seq: 1 });
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(fetchesBeforeUnmount);
  });

  it("retries with a live fetch when a rewind lands after click joined an in-flight prefetch", async () => {
    const joinedPrefetch = deferred<{ agentId: string; seq: number }>();
    const retryFetch = deferred<void>();
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" }],
    });
    runtime.prefetchAgentTimelinePage.mockReturnValueOnce(joinedPrefetch.promise);
    runtime.fetchAgentTimeline.mockReturnValueOnce(retryFetch.promise);
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const prompt1 = {
      id: "prompt-1",
      kind: "user_message" as const,
      text: "p1",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ rewindSeq, tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          rewindSeq,
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      {
        initialProps: {
          rewindSeq: null as number | null,
          tail: [] as (typeof prompt1)[],
        },
      },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.prefetchPromptJump(1);
      result.current.jumpToPrompt(1);
    });
    expect(runtime.fetchAgentTimeline).not.toHaveBeenCalled();

    // A rewind lands while the joined prefetch is still pending.
    rerender({ rewindSeq: 20, tail: [] });
    await act(async () => {
      joinedPrefetch.resolve({ agentId: "agent-1", seq: 1 });
    });

    // Must not apply the pre-rewind page; must retry with a live fetch and complete the jump.
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(1);

    rerender({ rewindSeq: 20, tail: [prompt1] });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("prompt-1"));
    await act(async () => {
      retryFetch.resolve();
    });
  });

  it("retries with a live fetch when a joined in-flight prefetch rejects", async () => {
    let rejectPrefetch!: (error: Error) => void;
    const failedPrefetch = new Promise<{ agentId: string; seq: number }>((_resolve, reject) => {
      rejectPrefetch = reject;
    });
    const retryFetch = deferred<void>();
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" }],
    });
    runtime.prefetchAgentTimelinePage.mockReturnValueOnce(failedPrefetch);
    runtime.fetchAgentTimeline.mockReturnValueOnce(retryFetch.promise);
    const onJumpError = vi.fn();
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const prompt1 = {
      id: "prompt-1",
      kind: "user_message" as const,
      text: "p1",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError,
        }),
      { initialProps: { tail: [] as (typeof prompt1)[] } },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.prefetchPromptJump(1);
      result.current.jumpToPrompt(1);
    });
    await act(async () => {
      rejectPrefetch(new Error("transient timeout"));
    });

    expect(onJumpError).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledTimes(1);

    rerender({ tail: [prompt1] });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("prompt-1"));
    await act(async () => {
      retryFetch.resolve();
    });
  });

  it("ignores a late joined prefetch after an overlapping history load already completed the jump", async () => {
    const latePrefetch = deferred<{ agentId: string; seq: number }>();
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" }],
    });
    runtime.prefetchAgentTimelinePage.mockReturnValueOnce(latePrefetch.promise);
    runtime.applyAgentTimelinePage.mockReturnValue("applied");
    const { viewportRef, scrollToMessage } = createOutlineViewport();
    const prompt1 = {
      id: "prompt-1",
      kind: "user_message" as const,
      text: "p1",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { tail: [] as (typeof prompt1)[] } },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => {
      result.current.prefetchPromptJump(1);
      result.current.jumpToPrompt(1);
    });

    // An overlapping older-history load delivers the target and finishes the jump first.
    rerender({ tail: [prompt1] });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledTimes(1));

    // Late resolution must not apply the page, recreate pendingJump, or scroll again.
    await act(async () => {
      latePrefetch.resolve({ agentId: "agent-1", seq: 1 });
    });
    expect(runtime.applyAgentTimelinePage).not.toHaveBeenCalled();
    expect(runtime.fetchAgentTimeline).not.toHaveBeenCalled();
    expect(scrollToMessage).toHaveBeenCalledTimes(1);
  });

  it("suppresses onJumpError when a superseded or unmounted live retry fails", async () => {
    let rejectRetry!: (error: Error) => void;
    const retryFetch = new Promise<void>((_resolve, reject) => {
      rejectRetry = reject;
    });
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [
        { seq: 1, timestamp: new Date(1).toISOString(), preview: "p1" },
        { seq: 2, timestamp: new Date(2).toISOString(), preview: "p2" },
      ],
    });
    runtime.fetchAgentTimeline.mockReturnValueOnce(retryFetch);
    runtime.fetchAgentTimeline.mockResolvedValueOnce(undefined);
    const onJumpError = vi.fn();
    const { viewportRef } = createOutlineViewport();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError,
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(2));
    act(() => {
      result.current.jumpToPrompt(1);
      result.current.jumpToPrompt(2);
    });
    await act(async () => {
      rejectRetry(new Error("timed out"));
    });
    expect(onJumpError).not.toHaveBeenCalled();
  });
});
