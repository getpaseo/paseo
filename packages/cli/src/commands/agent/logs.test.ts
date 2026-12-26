import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type {
  ConnectionState,
  DaemonClient,
  FetchAgentTimelinePayload,
  TimelineSubscription,
} from "@getpaseo/client/internal/daemon-client";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client-core";
import { toCommandError } from "../../output/index.js";
import { runAttachSession } from "./attach.js";
import {
  createFollowJsonWriter,
  createFollowTranscriptWriter,
  formatAgentActivityTranscript,
  fetchOneShotTimelineItems,
  runFollowMode,
} from "./logs.js";

// Two in a row still fit inside Vitest's 5 s test timeout, so a stall reports the unmet expectation.
const FOLLOW_WAIT = { timeout: 2_000 };

function page(seq: number, hasOlder: boolean): FetchAgentTimelinePayload {
  return {
    requestId: "request",
    agentId: "agent",
    agent: null,
    direction: "tail",
    projection: "projected",
    epoch: "epoch",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
    startCursor: { epoch: "epoch", seq },
    endCursor: { epoch: "epoch", seq },
    hasOlder,
    hasNewer: false,
    error: null,
    entries: [
      {
        provider: "codex",
        item: { type: "user_message", text: `row ${seq}` },
        timestamp: "2026-01-01T00:00:00Z",
        seqStart: seq,
        seqEnd: seq,
        sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: [],
      },
    ],
  };
}

describe("one-shot timeline paging", () => {
  it("walks bounded pages in chronological order and stops early on tailCount without limit 0", async () => {
    const requests: Array<Parameters<DaemonClient["fetchAgentTimeline"]>[1]> = [];
    const responses = [page(3, true), page(2, true), page(1, false)];
    const client = {
      async fetchAgentTimeline(
        _agentId: string,
        options?: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
      ) {
        requests.push(options);
        return responses.shift()!;
      },
    };
    expect(await fetchOneShotTimelineItems(client, "agent", undefined, undefined)).toEqual([
      { type: "user_message", text: "row 1" },
      { type: "user_message", text: "row 2" },
      { type: "user_message", text: "row 3" },
    ]);
    expect(
      requests.map((request) => [request?.direction, request?.limit, request?.cursor]),
    ).toEqual([
      ["tail", 200, undefined],
      ["before", 200, { epoch: "epoch", seq: 3 }],
      ["before", 200, { epoch: "epoch", seq: 2 }],
    ]);

    requests.length = 0;
    const tailResponses = [page(3, true), page(2, true), page(1, false)];
    expect(
      await fetchOneShotTimelineItems(
        {
          async fetchAgentTimeline(_agentId, options) {
            requests.push(options);
            return tailResponses.shift()!;
          },
        },
        "agent",
        undefined,
        2,
      ),
    ).toEqual([
      { type: "user_message", text: "row 2" },
      { type: "user_message", text: "row 3" },
    ]);
    expect(
      requests.map((request) => [request?.direction, request?.limit, request?.cursor]),
    ).toEqual([
      ["tail", 2, undefined],
      ["before", 2, { epoch: "epoch", seq: 3 }],
    ]);
  });

  it("propagates transport errors without retrying", async () => {
    let calls = 0;
    const client = {
      async fetchAgentTimeline() {
        calls++;
        throw new Error("disconnected");
      },
    };
    await expect(fetchOneShotTimelineItems(client, "agent", undefined, undefined)).rejects.toThrow(
      "disconnected",
    );
    expect(calls).toBe(1);
  });
  it.each([
    ["zero", { ...page(2, true), startCursor: { epoch: "epoch", seq: 0 } }],
    [
      "unsafe",
      { ...page(2, true), startCursor: { epoch: "epoch", seq: Number.MAX_SAFE_INTEGER + 1 } },
    ],
    ["wrong epoch", { ...page(2, true), startCursor: { epoch: "other", seq: 2 } }],
    ["past first row", { ...page(2, true), startCursor: { epoch: "epoch", seq: 3 } }],
    ["missing", { ...page(2, true), startCursor: null }],
    ["reset", { ...page(2, true), reset: true }],
    ["stale", { ...page(2, true), staleCursor: true }],
    ["gap", { ...page(2, true), gap: true }],
  ])("rejects %s on the first page", async (_name, response) => {
    const client = { fetchAgentTimeline: async () => response };
    await expect(
      fetchOneShotTimelineItems(client, "agent", undefined, undefined),
    ).rejects.toThrow();
  });

  it("rejects a repeated cursor and an epoch change", async () => {
    for (const next of [page(2, true), { ...page(1, false), epoch: "other" }]) {
      const pages = [page(2, true), next];
      const client = { fetchAgentTimeline: async () => pages.shift()! };
      await expect(
        fetchOneShotTimelineItems(client, "agent", undefined, undefined),
      ).rejects.toThrow();
    }
  });

  it("keeps older matches when timestamps are not monotonic", async () => {
    const newer = {
      ...page(3, true),
      entries: [{ ...page(3, true).entries[0], timestamp: "2000-01-01T00:00:00Z" }],
    };
    const older = {
      ...page(1, false),
      entries: [{ ...page(1, false).entries[0], timestamp: "2100-01-01T00:00:00Z" }],
    };
    const pages = [newer, older];
    const client = { fetchAgentTimeline: async () => pages.shift()! };
    expect(
      await fetchOneShotTimelineItems(client, "agent", Date.parse("2050-01-01"), undefined),
    ).toEqual([{ type: "user_message", text: "row 1" }]);
  });
});

function collect(items: readonly AgentTimelineItem[], turnId?: string): string {
  let output = "";
  const writer = createFollowTranscriptWriter((chunk) => {
    output += chunk;
  });
  for (const item of items) {
    writer.push(item, turnId);
  }
  writer.end();
  return output;
}

describe("createFollowTranscriptWriter", () => {
  it("keeps matching command output after each rejection in saved and followed logs", () => {
    const rejection = {
      type: "notification",
      level: "error",
      message: "Retry.",
    } as const;
    const output = {
      type: "assistant_message",
      text: "[System Error] Retry.",
    } as const;
    const items = [rejection, output, rejection, output];
    const pair = "[Error] Retry.\n[System Error] Retry.";
    expect.soft(formatAgentActivityTranscript(items)).toBe([pair, pair].join("\n"));
    expect(collect(items)).toBe([pair, pair, ""].join("\n"));
  });

  it("preserves multiline error notifications between streamed messages", () => {
    const items: AgentTimelineItem[] = [
      { type: "assistant_message", text: "Before.", messageId: "msg_1" },
      {
        type: "notification",
        level: "error",
        message: "First line.\nSecond line.",
      },
      { type: "error", message: "Existing error." },
      { type: "assistant_message", text: "After.", messageId: "msg_2" },
    ];
    const transcript = `Before.\n[Error] First line.\nSecond line.\n[Error] Existing error.\nAfter.`;

    expect(formatAgentActivityTranscript(items)).toBe(transcript);
    expect(collect(items)).toBe(`${transcript}\n`);
    expect(formatAgentActivityTranscript(items, 3)).toBe(
      `[Error] First line.\nSecond line.\n[Error] Existing error.\nAfter.`,
    );
    expect(formatAgentActivityTranscript(items, 0)).toBe("");
  });

  it("matches one-shot logs when reasoning and assistant text alternate", () => {
    const items: AgentTimelineItem[] = [
      { type: "reasoning", text: "Check " },
      { type: "reasoning", text: "the commands." },
      { type: "assistant_message", text: "I will list the commands.", messageId: "msg_1" },
      { type: "reasoning", text: "Then summarize." },
      { type: "assistant_message", text: "Done.", messageId: "msg_2" },
    ];

    expect(collect(items).trimEnd()).toBe(formatAgentActivityTranscript(items));
  });

  it("keeps a word that arrives split across fragments intact", () => {
    const output = collect([
      { type: "assistant_message", text: "the paseo-pr", messageId: "msg_1" },
      { type: "assistant_message", text: "-cycle label\n", messageId: "msg_1" },
    ]);

    expect(output).toBe("the paseo-pr-cycle label\n");
  });

  it("streams text as it arrives without inventing a line break", () => {
    const chunks: string[] = [];
    const writer = createFollowTranscriptWriter((chunk) => {
      chunks.push(chunk);
    });

    writer.push({
      type: "assistant_message",
      text: "first line",
      messageId: "msg_1",
    });
    expect(chunks.join("")).toBe("first line");

    writer.push({
      type: "assistant_message",
      text: "\nsecond",
      messageId: "msg_1",
    });
    expect(chunks.join("")).toBe("first line\nsecond");

    writer.push({
      type: "assistant_message",
      text: " line\n",
      messageId: "msg_1",
    });
    expect(chunks.join("")).toBe("first line\nsecond line");

    writer.end();
    expect(chunks.join("")).toBe("first line\nsecond line\n");
  });

  it("emits the same transcript the one-shot command prints for the same items", () => {
    const items: AgentTimelineItem[] = [
      {
        type: "assistant_message",
        text: "Plan for paseo-pr",
        messageId: "msg_1",
      },
      {
        type: "assistant_message",
        text: "-cycle:\n- build\n- test\n",
        messageId: "msg_1",
      },
      { type: "error", message: "boom" },
      { type: "assistant_message", text: "done", messageId: "msg_2" },
    ];

    expect(collect(items).trimEnd()).toBe(formatAgentActivityTranscript(items));
  });

  it("starts a new message when the messageId changes", () => {
    const output = collect([
      { type: "assistant_message", text: "first", messageId: "msg_1" },
      { type: "assistant_message", text: "second", messageId: "msg_2" },
    ]);

    expect(output).toBe("first\nsecond\n");
  });

  it("does not merge fragments across turns", () => {
    let output = "";
    const writer = createFollowTranscriptWriter((chunk) => {
      output += chunk;
    });

    writer.push({ type: "assistant_message", text: "first" }, "turn_1");
    writer.push({ type: "assistant_message", text: "second" }, "turn_2");
    writer.end();

    expect(output).toBe("first\nsecond\n");
  });

  it("prints one row per tool call when interleaved calls receive status updates", () => {
    const first = {
      type: "tool_call",
      callId: "a",
      name: "Bash",
      status: "running",
      detail: { type: "unknown", input: "ls", output: null },
      error: null,
    } as const;
    const second = { ...first, callId: "b" };
    const items: AgentTimelineItem[] = [first, second, { ...first, status: "completed" }];
    expect(collect(items)).toBe(collect([first, second]));
  });

  it("recognizes calls in the printed history and forgets them when the turn ends", () => {
    const call = {
      type: "tool_call",
      callId: "a",
      name: "Bash",
      status: "running",
      detail: { type: "unknown", input: "ls", output: null },
      error: null,
    } as const;
    const chunks: string[] = [];
    const writer = createFollowTranscriptWriter((chunk) => chunks.push(chunk), undefined, {
      items: [call],
      tailCount: 1,
    });
    writer.push({ ...call, status: "completed" });
    expect(chunks.join("")).toBe("[Bash]\n");
    writer.end();
    writer.push(call);
    expect(chunks.join("")).toBe("[Bash]\n[Bash]\n");
  });

  it.each([
    { tail: 2, expected: "[Bash]\n[Thought] Before after\n" },
    { tail: 1, expected: "[Thought] Before after\n[Bash]\n" },
  ])("uses the printed history when following with --tail $tail", ({ tail, expected }) => {
    const call = {
      type: "tool_call",
      callId: "a",
      name: "Bash",
      status: "running",
      detail: { type: "unknown", input: "ls", output: null },
      error: null,
    } as const;
    const history: AgentTimelineItem[] = [
      call,
      { type: "reasoning", text: "Before " },
      { type: "reasoning", text: "after" },
    ];
    let output = "";
    const writer = createFollowTranscriptWriter(
      (chunk) => {
        output += chunk;
      },
      undefined,
      { items: history, tailCount: tail },
    );
    writer.push({ ...call, status: "completed" });
    expect(output).toBe(expected);
  });

  it("prints the thought prefix once for a merged reasoning stream", () => {
    const output = collect([
      { type: "reasoning", text: "checking the" },
      { type: "reasoning", text: " lockfile\nthen the build\n" },
    ]);

    expect(output).toBe("[Thought] checking the lockfile\nthen the build\n");
  });

  it("keeps reasoning blocks separate across hidden timeline items", () => {
    let output = "";
    const writer = createFollowTranscriptWriter((chunk) => {
      output += chunk;
    }, "reasoning");
    writer.push({ type: "reasoning", text: "checking files" });
    writer.push({
      type: "tool_call",
      callId: "tool_1",
      name: "Bash",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: "ls", output: "files" },
    });
    writer.push({ type: "reasoning", text: "running tests" });
    writer.end();

    expect(output).toBe("[Thought] checking files\n[Thought] running tests\n");
  });

  it("keeps interior blank lines and drops trailing whitespace", () => {
    const output = collect([
      {
        type: "assistant_message",
        text: "  # Title\n\nBody\n\n  ",
        messageId: "msg_1",
      },
    ]);

    expect(output).toBe("# Title\n\nBody\n");
  });
});

describe("createFollowJsonWriter", () => {
  it("writes one JSON item per line and honours the filter", () => {
    let output = "";
    const writer = createFollowJsonWriter("tools", (chunk) => {
      output += chunk;
    });
    const toolCall = {
      type: "tool_call",
      callId: "call_1",
      name: "shell",
      status: "completed",
      detail: { type: "unknown", input: null, output: null },
      error: null,
    } as AgentTimelineItem;

    writer.push({ type: "assistant_message", text: "Running it.", messageId: "msg_1" });
    writer.push(toolCall);
    writer.end();

    expect(
      output
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([toolCall]);
  });
});

function createFollowTestClient(overrides?: {
  initialState?: ConnectionState;
  fetchAgentTimeline?: DaemonClient["fetchAgentTimeline"];
  subscribeAgentTimeline?: DaemonClient["subscribeAgentTimeline"];
  emitDisconnectedOnClose?: boolean;
}) {
  let state: ConnectionState = overrides?.initialState ?? { status: "connected" };
  const listeners = new Set<(status: ConnectionState) => void>();
  let unsubscribedTimeline = 0;
  let timelineSubscriptions = 0;
  let closeCalls = 0;
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const defaultReady = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const emitConnectionState = (next: ConnectionState) => {
    state = next;
    for (const listener of Array.from(listeners)) {
      listener(next);
    }
  };

  const defaultFetch: DaemonClient["fetchAgentTimeline"] = async () => ({
    ...page(1, false),
    entries: [],
  });

  const defaultSubscribe: DaemonClient["subscribeAgentTimeline"] = () => {
    timelineSubscriptions++;
    const stop = Object.assign(
      () => {
        unsubscribedTimeline++;
      },
      {
        ready: defaultReady,
        release: async () => {
          unsubscribedTimeline++;
        },
        subscriptionId: "sub_1",
      },
    ) satisfies TimelineSubscription;
    return stop;
  };

  const client = {
    subscribeConnectionStatus(listener: (status: ConnectionState) => void) {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    fetchAgentTimeline: overrides?.fetchAgentTimeline ?? defaultFetch,
    subscribeAgentTimeline: overrides?.subscribeAgentTimeline ?? defaultSubscribe,
    async close() {
      closeCalls++;
      if (overrides?.emitDisconnectedOnClose) {
        emitConnectionState({ status: "disconnected", reason: "Client closed" });
      }
    },
  };

  return {
    client,
    emitConnectionState,
    resolveReady: () => resolveReady(),
    rejectReady: (error: unknown) => rejectReady(error),
    get connectionListenerCount() {
      return listeners.size;
    },
    get timelineSubscriptions() {
      return timelineSubscriptions;
    },
    get unsubscribedTimeline() {
      return unsubscribedTimeline;
    },
    get closeCalls() {
      return closeCalls;
    },
  };
}

function assertCleanDisconnectError(error: unknown) {
  expect(error).toEqual({
    code: "DAEMON_CONNECTION_LOST",
    message: expect.any(String),
    details: expect.any(String),
  });
  expect(error).not.toBeInstanceOf(Error);
  const commandError = toCommandError(error);
  expect(commandError).toEqual({
    code: "DAEMON_CONNECTION_LOST",
    message: expect.any(String),
    details: expect.any(String),
  });
  expect("name" in commandError).toBe(false);
  expect(String(commandError.details)).not.toMatch(/^\s+at\s+/m);
}

describe("runFollowMode", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops cleanly without warning or stack trace when the daemon disconnects during history fetch", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    let rejectHistory!: (error: unknown) => void;
    const harness = createFollowTestClient({
      fetchAgentTimeline: () =>
        new Promise((_resolve, reject) => {
          rejectHistory = reject;
        }),
    });

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    // Reproduce DaemonClientCore.handleTransportClosed: in-flight RPCs reject before disconnected state emits.
    rejectHistory(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));
    harness.emitConnectionState({ status: "disconnected", reason: "Connection lost" });

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(harness.timelineSubscriptions).toBe(0);
    expect(harness.closeCalls).toBe(1);
    expect(harness.connectionListenerCount).toBe(0);
  });

  it("keeps the timeout warning fallback when history fetch times out", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const stopController = new AbortController();

    const harness = createFollowTestClient({
      fetchAgentTimeline: async () => {
        throw new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT");
      },
    });

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "1" },
      sinceTimestampMs: undefined,
      signal: stopController.signal,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    }, FOLLOW_WAIT);
    harness.resolveReady();
    stopController.abort();

    await expect(runPromise).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      "Warning: failed to fetch existing timeline",
      expect.objectContaining({ code: "DAEMON_REQUEST_TIMEOUT" }),
    );
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
  });

  it("stops with DAEMON_CONNECTION_LOST when the daemon disconnects during subscription setup", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createFollowTestClient();

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    }, FOLLOW_WAIT);
    harness.emitConnectionState({ status: "disconnected", reason: "Connection lost" });

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(logSpy).not.toHaveBeenCalled();
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
  });

  it("normalizes DAEMON_CONNECTION_LOST if subscription.ready rejects directly", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createFollowTestClient();

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    }, FOLLOW_WAIT);
    harness.rejectReady(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
  });

  it("ignores transient reconnects and stops on terminal disconnect during live stream", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createFollowTestClient();

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    }, FOLLOW_WAIT);
    harness.resolveReady();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Following logs"));
    }, FOLLOW_WAIT);

    harness.emitConnectionState({
      status: "disconnected",
      nextRetryAt: new Date(Date.now() + 1000).toISOString(),
    });
    await Promise.resolve();
    expect(harness.closeCalls).toBe(0);

    harness.emitConnectionState({ status: "disconnected", reason: "Daemon stopped" });

    let caught: unknown;
    try {
      await runPromise;
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
    expect(harness.connectionListenerCount).toBe(0);
  });

  it("rejects immediately when the client is already terminally disconnected", async () => {
    let fetchCalls = 0;
    const harness = createFollowTestClient({
      initialState: { status: "disconnected", reason: "Already closed" },
      fetchAgentTimeline: async () => {
        fetchCalls++;
        return { ...page(1, false), entries: [] };
      },
    });

    let caught: unknown;
    try {
      await runFollowMode({
        client: harness.client as unknown as DaemonClient,
        agentId: "agent_1",
        options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
        sinceTimestampMs: undefined,
      });
    } catch (error) {
      caught = error;
    }

    assertCleanDisconnectError(caught);
    expect(fetchCalls).toBe(0);
    expect(harness.timelineSubscriptions).toBe(0);
    expect(harness.connectionListenerCount).toBe(0);
    expect(harness.closeCalls).toBe(1);
  });

  it("detaches the disconnect watcher before client.close() on clean stop", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stopController = new AbortController();
    const harness = createFollowTestClient({ emitDisconnectedOnClose: true });

    const runPromise = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "0" },
      sinceTimestampMs: undefined,
      signal: stopController.signal,
    });

    await vi.waitFor(() => {
      expect(harness.timelineSubscriptions).toBe(1);
    }, FOLLOW_WAIT);
    harness.resolveReady();
    await vi.waitFor(() => {
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Following logs"));
    }, FOLLOW_WAIT);

    stopController.abort();
    await expect(runPromise).resolves.toBeUndefined();
    expect(harness.unsubscribedTimeline).toBe(1);
    expect(harness.closeCalls).toBe(1);
    expect(harness.connectionListenerCount).toBe(0);
  });

  it("fetches initial history with a bounded positive tail limit in follow mode and attach", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const followRequests: Array<Parameters<DaemonClient["fetchAgentTimeline"]>[1]> = [];
    const followStop = new AbortController();
    const followHarness = createFollowTestClient({
      fetchAgentTimeline: async (_agentId, options) => {
        followRequests.push(options);
        return page(1, false);
      },
    });

    const followRun = runFollowMode({
      client: followHarness.client as unknown as DaemonClient,
      agentId: "agent_1",
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" } },
      sinceTimestampMs: undefined,
      signal: followStop.signal,
    });
    await vi.waitFor(() => {
      expect(followHarness.timelineSubscriptions).toBe(1);
    }, FOLLOW_WAIT);
    followHarness.resolveReady();
    followStop.abort();
    await followRun;

    expect(followRequests).toHaveLength(1);
    expect(followRequests[0]).toMatchObject({ direction: "tail", projection: "projected" });
    expect(followRequests[0]?.limit).toBeGreaterThan(0);

    const attachRequests: Array<Parameters<DaemonClient["fetchAgentTimeline"]>[1]> = [];
    const attachStop = new AbortController();
    const attachHarness = createFollowTestClient({
      fetchAgentTimeline: async (_agentId, options) => {
        attachRequests.push(options);
        return page(1, false);
      },
    });

    const attachRun = runAttachSession({
      client: attachHarness.client as unknown as DaemonClient,
      agentId: "agent_1",
      signal: attachStop.signal,
    });
    await vi.waitFor(() => {
      expect(attachHarness.timelineSubscriptions).toBe(1);
    }, FOLLOW_WAIT);
    attachHarness.resolveReady();
    attachStop.abort();
    await attachRun;

    expect(attachRequests).toHaveLength(1);
    expect(attachRequests[0]).toMatchObject({ direction: "tail", projection: "projected" });
    expect(attachRequests[0]?.limit).toBeGreaterThan(0);
  });
});
