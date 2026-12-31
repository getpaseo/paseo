import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type {
  ConnectionState,
  DaemonClient,
  FetchAgentTimelineOptions,
  FetchAgentTimelinePayload,
  PaseoAgentTimelinePagesOptions,
  TimelineSubscription,
} from "@getpaseo/client/internal/daemon-client";
import {
  DaemonConnectionError,
  iterateAgentTimelinePages,
} from "@getpaseo/client/internal/daemon-client-core";
import { toCommandError } from "../../output/index.js";
import { runAttachSession } from "./attach.js";
import {
  createFollowJsonWriter,
  createFollowTranscriptWriter,
  formatAgentActivityTranscript,
  runFollowMode,
  runOneShotMode,
} from "./logs.js";
import { readLogHistory, selectLogTail } from "./logs-history.js";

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

function createPagedLogsClient(
  source: readonly FetchAgentTimelinePayload[] | Error,
  onStart?: (agentId: string, options?: PaseoAgentTimelinePagesOptions) => void,
): {
  client: Pick<DaemonClient, "fetchAgentTimelinePages">;
  getYieldedCount: () => number;
  getStartCount: () => number;
} {
  let yielded = 0;
  let starts = 0;
  return {
    getYieldedCount: () => yielded,
    getStartCount: () => starts,
    client: {
      fetchAgentTimelinePages(agentId, options) {
        starts += 1;
        onStart?.(agentId, options);
        if (source instanceof Error) {
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => Promise.reject(source),
              };
            },
          };
        }
        return (async function* () {
          for (const entry of source) {
            yielded += 1;
            yield entry;
          }
        })();
      },
    },
  };
}

function readItems(
  client: Pick<DaemonClient, "fetchAgentTimelinePages">,
  tail?: number,
): Promise<AgentTimelineItem[]> {
  return readLogHistory(client, "agent", {
    tail,
    sinceTimestampMs: undefined,
    filter: undefined,
    view: "items",
  });
}

describe("one-shot timeline paging", () => {
  it("walks bounded pages in chronological order and stops early on tailCount without limit 0", async () => {
    const started: Array<{ agentId: string; options?: PaseoAgentTimelinePagesOptions }> = [];
    const full = createPagedLogsClient(
      [page(3, true), page(2, true), page(1, false)],
      (agentId, options) => {
        started.push({ agentId, options });
      },
    );
    expect(await readItems(full.client)).toEqual([
      { type: "user_message", text: "row 1" },
      { type: "user_message", text: "row 2" },
      { type: "user_message", text: "row 3" },
    ]);
    expect(full.getYieldedCount()).toBe(3);
    expect(started).toEqual([
      { agentId: "agent", options: { direction: "tail", limit: 200, projection: "projected" } },
    ]);

    started.length = 0;
    const tail = createPagedLogsClient(
      [page(3, true), page(2, true), page(1, false)],
      (agentId, options) => {
        started.push({ agentId, options });
      },
    );
    expect(await readItems(tail.client, 2)).toEqual([
      { type: "user_message", text: "row 2" },
      { type: "user_message", text: "row 3" },
    ]);
    expect(tail.getYieldedCount()).toBe(2);
    expect(started).toEqual([
      { agentId: "agent", options: { direction: "tail", limit: 2, projection: "projected" } },
    ]);
  });

  it("propagates transport and paging validation errors without retrying", async () => {
    const failing = createPagedLogsClient(new Error("disconnected"));
    await expect(readItems(failing.client)).rejects.toThrow("disconnected");
    expect(failing.getStartCount()).toBe(1);

    const reset = createPagedLogsClient(
      new Error("Timeline changed while paging history; restart from the beginning."),
    );
    await expect(readItems(reset.client)).rejects.toThrow(/Timeline changed/);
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
    const writer = createFollowTranscriptWriter((chunk) => chunks.push(chunk), undefined, [call]);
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
      selectLogTail(history, tail, "transcript"),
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

/** The client's real page iterator over a fake timeline RPC. */
function pagesOver(
  fetch: DaemonClient["fetchAgentTimeline"],
): DaemonClient["fetchAgentTimelinePages"] {
  return (agentId, options) =>
    iterateAgentTimelinePages((pageOptions) => fetch(agentId, pageOptions), options);
}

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
    fetchAgentTimelinePages: pagesOver((...args) => client.fetchAgentTimeline(...args)),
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
      options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "10" },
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
        options: { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" }, tail: "10" },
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

/**
 * A daemon timeline that serves real bounded pages. `tail` and `before` split history by where a
 * row starts; `after` follows every write, so it also returns an older row updated since.
 */
function createTimelineHistory(
  items: readonly AgentTimelineItem[],
  timestampAt: (index: number) => string = () => "2026-01-01T00:00:00Z",
  turnAt?: (index: number) => string | undefined,
) {
  type Entry = FetchAgentTimelinePayload["entries"][number];
  const rows = new Map<number, Entry>();
  /** The row each seq wrote: `writes[seq - 1]` is that row's `seqStart`. A rewind writes no row. */
  const writes: Array<number | null> = [];
  const retirements: NonNullable<FetchAgentTimelinePayload["retirements"]> = [];
  const requests: FetchAgentTimelineOptions[] = [];
  let epoch = "epoch";

  const append = (item: AgentTimelineItem, timestamp = timestampAt(writes.length)) => {
    const seq = writes.length + 1;
    writes.push(seq);
    rows.set(seq, { ...page(seq, false).entries[0], item, timestamp, turnId: turnAt?.(seq - 1) });
  };
  const update = (seqStart: number, item: AgentTimelineItem, timestamp: string) => {
    writes.push(seqStart);
    rows.set(seqStart, { ...rows.get(seqStart)!, item, timestamp, seqEnd: writes.length });
  };
  const rewind = (retireFromSeq: number) => {
    writes.push(null);
    retirements.push({ seq: writes.length, retireFromSeq });
    for (const seqStart of rows.keys()) {
      if (seqStart >= retireFromSeq) rows.delete(seqStart);
    }
  };
  for (const item of items) append(item);

  const readAfter = (cursorSeq: number, limit: number) => {
    const selected = new Set<number>();
    let endSeq = cursorSeq;
    for (const seqStart of writes.slice(cursorSeq)) {
      if (seqStart !== null && rows.has(seqStart) && !selected.has(seqStart)) {
        if (selected.size === limit) break;
        selected.add(seqStart);
      }
      endSeq += 1;
    }
    return {
      seqStarts: [...selected].sort((left, right) => left - right),
      startSeq: cursorSeq + 1,
      endSeq,
    };
  };
  const readBack = (beforeSeq: number, limit: number) => {
    const seqStarts = [...rows.keys()].filter((seqStart) => seqStart < beforeSeq).slice(-limit);
    return { seqStarts, startSeq: seqStarts[0] ?? 0, endSeq: beforeSeq - 1 };
  };

  const fetchAgentTimeline: DaemonClient["fetchAgentTimeline"] = async (_agentId, options = {}) => {
    requests.push(options);
    const { direction = "tail", cursor, limit = 0 } = options;
    const reset = cursor !== undefined && cursor.epoch !== epoch;
    const { seqStarts, startSeq, endSeq } =
      direction === "after" && !reset
        ? readAfter(cursor?.seq ?? 0, limit)
        : readBack((!reset && cursor?.seq) || writes.length + 1, limit);
    const covered = startSeq > 0 && endSeq >= startSeq;
    return {
      ...page(1, false),
      direction,
      epoch,
      reset,
      staleCursor: reset,
      entries: seqStarts.map((seqStart) => rows.get(seqStart)!),
      retirements: retirements.filter(({ seq }) => seq >= startSeq && seq <= endSeq),
      startCursor: covered ? { epoch, seq: startSeq } : null,
      endCursor: covered ? { epoch, seq: endSeq } : null,
      hasOlder: covered && [...rows.keys()].some((seqStart) => seqStart < startSeq),
      hasNewer: covered && endSeq < writes.length,
    };
  };

  const history = {
    append,
    update,
    rewind,
    replace: () => {
      epoch = "replaced";
    },
    requests,
    fetchAgentTimeline,
    fetchAgentTimelinePages: pagesOver((...args) => history.fetchAgentTimeline(...args)),
  };
  return history;
}

function userRows(count: number): AgentTimelineItem[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "user_message",
    text: `row ${index + 1}`,
  }));
}

function userLines(from: number, to: number): string {
  return Array.from({ length: to - from + 1 }, (_, index) => `[User] row ${from + index}`).join(
    "\n",
  );
}

/** Rows 1..count, with an error in each of the given positions. */
function rowsWithErrors(count: number, errorRows: readonly number[]): AgentTimelineItem[] {
  return userRows(count).map((item, index) =>
    errorRows.includes(index + 1) ? { type: "error", message: `boom ${index + 1}` } : item,
  );
}

const OLD = "2020-01-01T00:00:00Z";
const RECENT = "2026-01-01T00:00:00Z";
const TARGET = { kind: "endpoint", host: "127.0.0.1:1234" } as const;

function bash(status: "running" | "completed"): AgentTimelineItem {
  return {
    type: "tool_call",
    callId: "late",
    name: "Bash",
    status,
    error: null,
    detail: { type: "unknown", input: "make", output: status === "completed" ? "ok" : null },
  };
}

/** A call starts first, `count` old rows follow, and the call finishes after them, recently. */
function historyWithLateCall(count: number) {
  const history = createTimelineHistory([bash("running"), ...userRows(count)], () => OLD);
  history.update(1, bash("completed"), RECENT);
  return history;
}

/** Runs `change` right after the daemon answers request number `at`. */
function changeDuringRead(
  history: ReturnType<typeof createTimelineHistory>,
  at: number,
  change: () => void,
): void {
  const fetch = history.fetchAgentTimeline;
  history.fetchAgentTimeline = async (agentId, options) => {
    const result = await fetch(agentId, options);
    if (history.requests.length === at) change();
    return result;
  };
}

function directions(history: ReturnType<typeof createTimelineHistory>) {
  return history.requests.map((request) => request.direction);
}

async function printOneShot(
  history: ReturnType<typeof createTimelineHistory>,
  options: { tail?: string; filter?: string; since?: string; json?: boolean; turnId?: string },
): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  await runOneShotMode({
    client: {
      fetchAgentTimelinePages: history.fetchAgentTimelinePages,
      close: async () => {},
    },
    agentId: "agent",
    options: { daemonTarget: TARGET, ...options },
    sinceTimestampMs: options.since === undefined ? undefined : Date.parse(options.since),
  });
  return lines.join("\n");
}

describe("one-shot logs history", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("selects the exact turn before tailing or rendering, including older pages", async () => {
    const history = createTimelineHistory(userRows(500), undefined, (index) => {
      if (index < 3) return "a1";
      return index < 300 ? undefined : "a10";
    });
    expect(await printOneShot(history, { turnId: "a1", tail: "2" })).toBe(userLines(2, 3));
    expect(directions(history)).toEqual(["tail", "before", "before", "after"]);
    expect(JSON.parse(await printOneShot(history, { turnId: "a1", json: true }))).toEqual({
      agentId: "agent",
      items: userRows(3),
    });
  });

  it("retires an exact turn rewound during paging without printing replacement content", async () => {
    const history = createTimelineHistory(userRows(500), undefined, (index) =>
      index >= 250 && index < 260 ? "a1" : "a2",
    );
    changeDuringRead(history, 2, () => {
      history.rewind(251);
      history.append({ type: "assistant_message", text: "replacement" });
    });
    await expect(printOneShot(history, { turnId: "a1", json: true })).rejects.toThrow(
      /unavailable/,
    );
    expect(console.log).not.toHaveBeenCalled();
  });

  it("does not publish an exact turn when the epoch resets before catch-up", async () => {
    const history = createTimelineHistory(userRows(250), undefined, () => "a1");
    changeDuringRead(history, 2, history.replace);
    await expect(printOneShot(history, { turnId: "a1" })).rejects.toThrow(/Timeline changed/);
    expect(console.log).not.toHaveBeenCalled();
  });

  it("reads only the newest page for --tail 10 in plain text", async () => {
    const history = createTimelineHistory(userRows(1000));

    expect(await printOneShot(history, { tail: "10" })).toBe(userLines(991, 1000));
    expect(history.requests).toHaveLength(1);
  });

  it("stops at the last page it needs for a tail larger than one page", async () => {
    const history = createTimelineHistory(userRows(1000));

    expect(await printOneShot(history, { tail: "500" })).toBe(userLines(501, 1000));
    expect(history.requests).toHaveLength(3);
  });

  it("stops once --tail entries newer than --since are collected", async () => {
    const history = createTimelineHistory(userRows(1000), (index) => (index < 500 ? OLD : RECENT));

    expect(await printOneShot(history, { tail: "10", since: RECENT })).toBe(userLines(991, 1000));
    expect(history.requests).toHaveLength(1);
  });

  it.each([{ rows: 1_000 }, { rows: 10_000 }])(
    "reads two pages of a $rows row chat when nothing is newer than --since",
    async ({ rows }) => {
      const history = createTimelineHistory(userRows(rows), () => OLD);

      expect(await printOneShot(history, { since: RECENT })).toBe("No activity to display.");
      expect(directions(history)).toEqual(["tail", "after"]);
    },
  );

  it.each([{ tail: undefined }, { tail: "20" }])(
    "stops one page past the --since cutoff with --tail $tail",
    async ({ tail }) => {
      const history = createTimelineHistory(userRows(10_000), (index) =>
        index < 9_990 ? OLD : RECENT,
      );

      expect(await printOneShot(history, { tail, since: RECENT })).toBe(userLines(9_991, 10_000));
      expect(directions(history)).toEqual(["tail", "before", "after", "after"]);
    },
  );

  it("reads a chat once when every row is newer than --since", async () => {
    const history = createTimelineHistory(userRows(600));

    expect(await printOneShot(history, { since: OLD })).toBe(userLines(1, 600));
    expect(directions(history)).toEqual(["tail", "before", "before"]);
  });

  it.each([{ rows: 0 }, { rows: 50 }])(
    "reads a $rows row chat once when nothing is newer than --since",
    async ({ rows }) => {
      const history = createTimelineHistory(userRows(rows), () => OLD);

      expect(await printOneShot(history, { since: RECENT })).toBe("No activity to display.");
      expect(directions(history)).toEqual(["tail"]);
    },
  );

  it("finds a call that started long before --since and finished after it", async () => {
    const history = historyWithLateCall(1_000);

    expect(JSON.parse(await printOneShot(history, { since: RECENT, json: true })).items).toEqual([
      bash("completed"),
    ]);
    expect(directions(history)).toEqual(["tail", "after"]);
  });

  it("prints a late call once, in its place, among the rows newer than --since", async () => {
    const history = historyWithLateCall(1_000);
    for (const item of userRows(300)) history.append(item, RECENT);
    // A second update makes the call appear on two forward pages.
    history.update(1, bash("completed"), RECENT);

    expect(await printOneShot(history, { since: RECENT })).toBe(`[Bash]\n${userLines(1, 300)}`);
    expect(await printOneShot(history, { since: RECENT, tail: "301" })).toBe(
      `[Bash]\n${userLines(1, 300)}`,
    );
    expect(await printOneShot(history, { since: RECENT, tail: "300" })).toBe(userLines(1, 300));
    expect(await printOneShot(history, { since: RECENT, filter: "tools" })).toBe("[Bash]");
  });

  it("reads past recent rows that --filter hides", async () => {
    const history = createTimelineHistory(rowsWithErrors(2_000, [100, 1_201]), (index) =>
      index < 1_200 ? OLD : RECENT,
    );

    expect(await printOneShot(history, { since: RECENT, filter: "errors" })).toBe(
      "[Error] boom 1201",
    );
  });

  it("reads past a page whose rows this CLI cannot show", async () => {
    const history = createTimelineHistory(userRows(600), () => RECENT);
    const fetch = history.fetchAgentTimeline;
    history.fetchAgentTimeline = async (agentId, options) => {
      const result = await fetch(agentId, options);
      return history.requests.length === 1 ? { ...result, entries: [] } : result;
    };

    expect(await printOneShot(history, { since: RECENT })).toBe(userLines(1, 400));
  });

  it("leaves out rows that a rewind removes while --since is being read", async () => {
    for (const request of [1, 2, 3]) {
      const history = createTimelineHistory(userRows(1_000), (index) =>
        index < 900 ? OLD : RECENT,
      );
      changeDuringRead(history, request, () => history.rewind(951));

      expect(await printOneShot(history, { since: RECENT })).toBe(userLines(901, 950));
    }
  });

  it("fails when the history is replaced while --since is being read", async () => {
    for (const request of [1, 2, 3]) {
      const history = createTimelineHistory(userRows(1_000), (index) =>
        index < 900 ? OLD : RECENT,
      );
      changeDuringRead(history, request, history.replace);

      await expect(printOneShot(history, { since: RECENT })).rejects.toThrow(/Timeline changed/);
    }
  });

  it("reads back until --filter has --tail matches", async () => {
    const history = createTimelineHistory(rowsWithErrors(1000, [10, 700, 750, 990]));

    expect(await printOneShot(history, { tail: "2", filter: "errors" })).toBe(
      "[Error] boom 750\n[Error] boom 990",
    );
    expect(history.requests).toHaveLength(2);
  });

  it.each([
    { filter: "notification", item: { type: "notification", level: "error", message: "boom" } },
    { filter: "errors", item: { type: "error", message: "boom" } },
  ] as const)(
    "stops at the first --filter $filter match, which older pages cannot change",
    async ({ filter, item }) => {
      const history = createTimelineHistory([...userRows(600), item]);

      expect(await printOneShot(history, { tail: "1", filter })).toBe("[Error] boom");
      expect(history.requests).toHaveLength(1);
    },
  );

  it("prints an entry that filtering joins across pages in full", async () => {
    // Without the tool calls between them, the thoughts read as one entry.
    const items = Array.from({ length: 300 }, (_, index): AgentTimelineItem[] => [
      { type: "reasoning", text: `${index};` },
      {
        type: "tool_call",
        callId: `call-${index}`,
        name: "Bash",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: "ls", output: "" },
      },
    ]).flat();
    const thoughts = items.filter((item) => item.type === "reasoning");

    expect(await printOneShot(createTimelineHistory(items), { tail: "1", filter: "text" })).toBe(
      formatAgentActivityTranscript(thoughts, 1),
    );
  });

  it("reads far enough back to join a message split around a notice", async () => {
    const items: AgentTimelineItem[] = [
      { type: "user_message", text: "hi" },
      { type: "assistant_message", text: "Hel", messageId: "msg_1" },
      { type: "notification", level: "info", message: "note" },
      { type: "assistant_message", text: "lo", messageId: "msg_1" },
    ];

    expect(await printOneShot(createTimelineHistory(items), { tail: "1" })).toBe(
      formatAgentActivityTranscript(items, 1),
    );
  });
});

describe("follow logs history", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function follow(
    history: ReturnType<typeof createTimelineHistory>,
    options: { tail?: string; filter?: string; since?: string },
  ): Promise<{ transcript: string; header: string }> {
    let transcript = "";
    const notices: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      transcript += String(chunk);
      return true;
    });
    vi.spyOn(console, "log").mockImplementation((line: string) => void notices.push(line));
    const stopController = new AbortController();
    const harness = createFollowTestClient({ fetchAgentTimeline: history.fetchAgentTimeline });

    const run = runFollowMode({
      client: harness.client as unknown as DaemonClient,
      agentId: "agent",
      options: { daemonTarget: TARGET, ...options },
      sinceTimestampMs: options.since === undefined ? undefined : Date.parse(options.since),
      signal: stopController.signal,
    });
    harness.resolveReady();
    await vi.waitFor(() => {
      expect(notices).toContainEqual(expect.stringContaining("Following logs"));
    }, FOLLOW_WAIT);
    stopController.abort();
    await run;
    vi.restoreAllMocks();
    return { transcript: transcript.trimEnd(), header: notices.join("\n").trim() };
  }

  it("shows --tail entries beyond one page", async () => {
    const { transcript, header } = await follow(createTimelineHistory(userRows(1000)), {
      tail: "500",
    });

    expect(transcript).toBe(userLines(501, 1000));
    expect(header).toContain("(last 500 entries;");
  });

  it("reports how many entries it printed when history is shorter than --tail", async () => {
    const { transcript, header } = await follow(createTimelineHistory(userRows(250)), {
      tail: "500",
    });

    expect(transcript).toBe(userLines(1, 250));
    expect(header).toContain("(last 250 entries;");
  });

  it("does not count an entry the transcript leaves out", async () => {
    const items: AgentTimelineItem[] = [
      ...userRows(2),
      { type: "notification", level: "info", message: "note" },
    ];

    const { transcript, header } = await follow(createTimelineHistory(items), { tail: "2" });

    expect(transcript).toBe(userLines(2, 2));
    expect(header).toContain("(last 1 entry;");
  });

  it("finds --filter matches older than one page", async () => {
    const { transcript, header } = await follow(
      createTimelineHistory(rowsWithErrors(600, [3, 4])),
      { filter: "errors" },
    );

    expect(transcript).toBe("[Error] boom 3\n[Error] boom 4");
    expect(header).toContain("(last 2 entries;");
  });

  it("finds --since matches older than one page", async () => {
    const history = createTimelineHistory(userRows(600), (index) => (index < 100 ? OLD : RECENT));

    const { transcript, header } = await follow(history, { tail: "1000", since: RECENT });

    expect(transcript).toBe(userLines(101, 600));
    expect(header).toContain("(last 500 entries;");
  });

  it("counts a call that finished after --since and stops reading at the cutoff", async () => {
    const history = historyWithLateCall(1_000);
    for (const item of userRows(3)) history.append(item, RECENT);

    const wide = await follow(history, { since: RECENT });
    expect(wide.transcript).toBe(`[Bash]\n${userLines(1, 3)}`);
    expect(wide.header).toContain("(last 4 entries;");
    expect(directions(history)).toEqual(["tail", "before", "after", "after"]);

    const narrow = await follow(history, { since: RECENT, tail: "2" });
    expect(narrow.transcript).toBe(userLines(2, 3));
    expect(narrow.header).toContain("(last 2 entries;");
  });

  it("includes rows that arrive while older pages are being read", async () => {
    const history = createTimelineHistory(userRows(600));
    changeDuringRead(history, 2, () => history.append({ type: "user_message", text: "row 601" }));

    const { transcript } = await follow(history, { tail: "300" });

    expect(transcript).toBe(userLines(302, 601));
  });
});
