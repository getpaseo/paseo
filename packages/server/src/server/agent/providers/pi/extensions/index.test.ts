import { describe, expect, test, vi } from "vitest";
import { mkdtemp, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderSubagentInputEvent } from "../../../provider-subagents/store.js";
import { createPiExtensionHost } from "./index.js";
import { PiHistoryMapper } from "../history-mapper.js";
import { parseToolArgs, parseToolResult } from "../tool-call-mapper.js";
import type { PiExtension } from "./contract.js";
import { PiPermissionResponseError } from "../extension-ui-answer.js";
import { PiExtensionHost } from "./host.js";

function createDeferred<T>() {
  let resolvePromise: ((value: T) => void) | undefined;
  let rejectPromise: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((resolveFn, rejectFn) => {
    resolvePromise = resolveFn;
    rejectPromise = rejectFn;
  });
  return {
    promise,
    resolve(value: T): void {
      resolvePromise?.(value);
    },
    reject(reason?: unknown): void {
      rejectPromise?.(reason);
    },
  };
}

function childTimelineEvent(id: string, text: string): ProviderSubagentInputEvent {
  return {
    type: "timeline",
    id,
    item: { type: "assistant_message", text },
  };
}

function createFakeFollower(options: { autoResolveAfter?: number } = {}) {
  const reads: Array<ReturnType<typeof createDeferred<ProviderSubagentInputEvent[]>>> = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  let active = 0;
  let maxConcurrent = 0;

  return {
    reads,
    get maxConcurrent() {
      return maxConcurrent;
    },
    waitForReadCount(count: number): Promise<void> {
      if (reads.length >= count) return Promise.resolve();
      return new Promise<void>((resolveFn) => {
        waiters.push({ count, resolve: resolveFn });
      });
    },
    resolveRead(index: number, events: ProviderSubagentInputEvent[]): void {
      const deferred = reads[index];
      if (!deferred) {
        throw new Error(`Expected read #${index + 1} to have started`);
      }
      deferred.resolve(events);
    },
    reader: {
      readNew: async (): Promise<ProviderSubagentInputEvent[]> => {
        const deferred = createDeferred<ProviderSubagentInputEvent[]>();
        reads.push(deferred);
        if (options.autoResolveAfter !== undefined && reads.length > options.autoResolveAfter) {
          deferred.resolve([]);
        }
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const waiter = waiters[i];
          if (waiter && reads.length >= waiter.count) {
            waiters.splice(i, 1);
            waiter.resolve();
          }
        }
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        try {
          return await deferred.promise;
        } finally {
          active -= 1;
        }
      },
    },
  };
}

const throwingAdapter: PiExtension = {
  id: "throwing-test-adapter",
  createSession: () => ({
    mapToolCall: () => {
      throw new Error("tool failed");
    },
    mapDialog: () => {
      throw new Error("dialog failed");
    },
    respondToPermission: () => {
      throw new Error("response failed");
    },
    onToolStart: () => {
      throw new Error("start failed");
    },
    onToolEnd: () => {
      throw new Error("end failed");
    },
    mapCustomMessage: () => {
      throw new Error("custom failed");
    },
  }),
};

describe("Pi extension host", () => {
  test("streams appended child rows before the child completes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-pi-live-child-"));
    const file = join(dir, "child.jsonl");
    const received: string[] = [];
    const host = new PiExtensionHost([
      {
        id: "child",
        createSession: () => ({
          mapToolCall: () => ({
            subagents: [{ type: "upsert", id: "child-1", status: "running" }],
            childSessions: [{ id: "child-1", file }],
          }),
        }),
      },
    ]);
    try {
      host.follow((event) => {
        if (event.type === "provider_subagent" && event.event.type === "timeline") {
          received.push(JSON.stringify(event.event.item));
        }
      });
      host.mapToolCall({
        callId: "x",
        toolName: "child",
        args: {},
        status: "completed",
        result: null,
      });
      await appendFile(
        file,
        '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"BEGIN"}]}}\n',
      );
      await expect.poll(() => received.length).toBe(1);
      await appendFile(
        file,
        '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"DO',
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(received).toHaveLength(1);
      await appendFile(file, 'NE"}]}}\n');
      await expect.poll(() => received.length).toBe(2);
      expect(received.join(" ")).toContain("DONE");
    } finally {
      host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips overlapping follower ticks while a slow readNew() is in flight", async () => {
    vi.useFakeTimers();
    const follower = createFakeFollower();
    const received: string[] = [];

    const host = new PiExtensionHost(
      [
        {
          id: "child",
          createSession: () => ({
            mapToolCall: () => ({
              subagents: [{ type: "upsert", id: "child-1", status: "running" }],
              childSessions: [{ id: "child-1", file: "/unused" }],
            }),
          }),
        },
      ],
      undefined,
      undefined,
      undefined,
      {},
      () => follower.reader,
    );

    try {
      host.follow((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "assistant_message"
        ) {
          received.push(event.event.item.text);
        }
      });

      const launch = host.mapToolCall({
        callId: "x",
        toolName: "child",
        args: {},
        status: "running",
        result: null,
      });
      await follower.waitForReadCount(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(follower.reads).toHaveLength(1);
      expect(follower.maxConcurrent).toBe(1);

      follower.resolveRead(0, [childTimelineEvent("child-1", "first")]);
      await launch?.hydration;

      expect(follower.reads).toHaveLength(1);
      expect(received).toEqual(["first"]);

      await vi.advanceTimersByTimeAsync(250);
      await follower.waitForReadCount(2);
      const secondDelivered = createDeferred<void>();
      host.follow((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "assistant_message"
        ) {
          received.push(event.event.item.text);
          secondDelivered.resolve();
        }
      });
      follower.resolveRead(1, [childTimelineEvent("child-1", "second")]);
      await secondDelivered.promise;
      expect(received).toEqual(["first", "second"]);
    } finally {
      host.close();
      vi.useRealTimers();
    }
  });

  test("does not start queued or post-close readNew() calls or emit events after close()", async () => {
    vi.useFakeTimers();
    const follower = createFakeFollower({ autoResolveAfter: 1 });
    const received: string[] = [];

    const host = new PiExtensionHost(
      [
        {
          id: "child",
          createSession: () => ({
            mapToolCall: (call) => ({
              subagents: [
                {
                  type: "upsert",
                  id: "child-1",
                  status: call.status === "completed" ? "completed" : "running",
                },
              ],
              childSessions: [{ id: "child-1", file: "/unused" }],
            }),
          }),
        },
      ],
      undefined,
      undefined,
      undefined,
      {},
      () => follower.reader,
    );

    try {
      host.follow((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "assistant_message"
        ) {
          received.push(event.event.item.text);
        }
      });

      const launch = host.mapToolCall({
        callId: "x",
        toolName: "child",
        args: {},
        status: "running",
        result: null,
      });
      await follower.waitForReadCount(1);

      await vi.advanceTimersByTimeAsync(500);
      const finish = host.mapToolCall({
        callId: "x",
        toolName: "child",
        args: {},
        status: "completed",
        result: null,
      });

      host.close();

      follower.resolveRead(0, [childTimelineEvent("child-1", "late")]);
      await Promise.all([launch?.hydration, finish?.hydration]);
      await vi.advanceTimersByTimeAsync(500);

      expect(follower.reads).toHaveLength(1);
      expect(received).toEqual([]);
    } finally {
      host.close();
      vi.useRealTimers();
    }
  });

  test("runs one sequential final read when a child finishes during an in-flight tick", async () => {
    vi.useFakeTimers();
    const follower = createFakeFollower();
    const received: string[] = [];

    const host = new PiExtensionHost(
      [
        {
          id: "child",
          createSession: () => ({
            mapToolCall: (call) => ({
              subagents: [
                {
                  type: "upsert",
                  id: "child-1",
                  status: call.status === "completed" ? "completed" : "running",
                },
              ],
              childSessions: [{ id: "child-1", file: "/unused" }],
            }),
          }),
        },
      ],
      undefined,
      undefined,
      undefined,
      {},
      () => follower.reader,
    );

    try {
      host.follow((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "assistant_message"
        ) {
          received.push(event.event.item.text);
        }
      });

      const launch = host.mapToolCall({
        callId: "x",
        toolName: "child",
        args: {},
        status: "running",
        result: null,
      });
      await follower.waitForReadCount(1);
      follower.resolveRead(0, []);
      await launch?.hydration;

      await vi.advanceTimersByTimeAsync(250);
      await follower.waitForReadCount(2);

      const finish = host.mapToolCall({
        callId: "x",
        toolName: "child",
        args: {},
        status: "completed",
        result: null,
      });
      expect(follower.reads).toHaveLength(2);
      expect(follower.maxConcurrent).toBe(1);

      follower.resolveRead(1, [childTimelineEvent("child-1", "mid")]);
      await follower.waitForReadCount(3);
      expect(follower.maxConcurrent).toBe(1);

      follower.resolveRead(2, [childTimelineEvent("child-1", "final")]);
      await finish?.hydration;

      expect(received).toEqual(["mid", "final"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(follower.reads).toHaveLength(3);
    } finally {
      host.close();
      vi.useRealTimers();
    }
  });

  test("unrefs the follow interval so an unclosed host does not hold the event loop open", () => {
    const countRefdTimeouts = () =>
      process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
    const host = new PiExtensionHost([]);
    try {
      const before = countRefdTimeouts();
      host.follow(() => {});
      expect(countRefdTimeouts()).toBe(before);
    } finally {
      host.close();
    }
  });
  test("names one launching call for a nested child, at launch and in later reports", () => {
    const upsert = { type: "upsert" as const, id: "child", toolCallId: "script/1" };
    const host = new PiExtensionHost([
      {
        id: "nested-launch",
        createSession: () => ({
          mapToolCall: () => ({ subagents: [{ ...upsert, status: "running" }] }),
          mapRuntimeNotification: () => ({ subagents: [{ ...upsert, status: "completed" }] }),
        }),
      },
    ]);
    const launch = host.mapToolCall({
      callId: "script/1",
      rowCallId: "script",
      toolName: "spawn",
      args: {},
      status: "running",
      result: null,
    });
    const report = host.mapRuntimeNotification("done");

    const running = { ...upsert, toolCallId: "script", status: "running" };
    const completed = { ...upsert, toolCallId: "script", status: "completed" };
    expect(launch?.subagents).toEqual([running]);
    expect(launch?.events).toEqual([{ type: "provider_subagent", provider: "pi", event: running }]);
    expect(report?.subagents).toEqual([completed]);
    expect(report?.events).toEqual([
      { type: "provider_subagent", provider: "pi", event: completed },
    ]);
  });

  test("declines a throwing adapter and preserves generic history", async () => {
    const host = createPiExtensionHost(undefined, [throwingAdapter]);
    const mapper = new PiHistoryMapper("pi", [], {}, host);
    const events = await mapper.mapMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "other", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "other",
        content: [{ type: "text", text: "ok" }],
      },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
    expect(events.filter((event) => event.type === "timeline")).toHaveLength(3);
    expect(await mapper.hydrate()).toEqual([]);
  });

  test("declines throwing lifecycle and dialog hooks", () => {
    const host = createPiExtensionHost(undefined, [throwingAdapter]);
    const call = {
      callId: "x",
      toolName: "other",
      args: {},
      status: "running" as const,
      result: null,
    };
    expect(host.onToolStart(call)).toBeUndefined();
    expect(() => host.onToolEnd(call)).not.toThrow();
    expect(
      host.mapDialog(
        {
          type: "extension_ui_request",
          id: "ui-1",
          method: "select",
          title: "Pick",
          options: ["A"],
        },
        "pi",
      ),
    ).toBeUndefined();
    expect(
      host.respondToPermission(
        { id: "ui-1", provider: "pi", kind: "question", title: "Pick", input: { questions: [] } },
        { behavior: "allow" },
      ),
    ).toBeUndefined();
    expect(
      host.mapCustomMessage({ role: "custom", customType: "other", content: "hello" }),
    ).toBeUndefined();
  });

  test("rethrows PiPermissionResponseError from respondToPermission without swallowing it", () => {
    const host = createPiExtensionHost(undefined, [
      {
        id: "rejecting-permission-adapter",
        createSession: () => ({
          respondToPermission: () => {
            throw new PiPermissionResponseError("must pick an offered option");
          },
        }),
      },
    ]);
    expect(() =>
      host.respondToPermission(
        { id: "ui-1", provider: "pi", kind: "question", title: "Pick", input: { questions: [] } },
        { behavior: "allow" },
      ),
    ).toThrow(PiPermissionResponseError);
  });

  test("rejected child hydration emits no events", async () => {
    const host = new PiExtensionHost(
      [
        {
          id: "child",
          createSession: () => ({
            mapToolCall: () => ({ childSessions: [{ id: "child-1", file: "unused" }] }),
          }),
        },
      ],
      undefined,
      2 * 1024 * 1024,
      async () => {
        throw new Error("read failed");
      },
    );
    const output = host.mapToolCall({
      callId: "x",
      toolName: "other",
      args: {},
      status: "completed",
      result: null,
    });
    expect(await output?.hydration).toEqual([]);
  });

  test("limits total child reads during replay", async () => {
    const reads: string[] = [];
    const host = new PiExtensionHost(
      [
        {
          id: "child",
          createSession: () => ({
            mapToolCall: () => ({
              childSessions: Array.from({ length: 10 }, (_, index) => ({
                id: String(index),
                file: String(index),
              })),
            }),
          }),
        },
      ],
      undefined,
      16 * 1024 * 1024,
      async (id) => {
        reads.push(id);
        return [];
      },
    );
    const output = host.mapToolCall({
      callId: "x",
      toolName: "other",
      args: {},
      status: "completed",
      result: null,
    });
    await output?.hydration;
    expect(reads).toHaveLength(8);
  });
  test("claims a tool, declines an unrelated one, and maps history like live events", async () => {
    const host = createPiExtensionHost();
    const args = { agent: "scout", task: "Inspect files" };
    const result = parseToolResult({ content: [{ type: "text", text: "Found two files" }] });
    const live = host.mapToolCall({
      callId: "call-1",
      toolName: "subagent",
      args,
      status: "completed",
      result,
    });
    expect(live).toEqual(
      expect.objectContaining({
        detail: {
          type: "sub_agent",
          subAgentType: "scout",
          description: "Inspect files",
          log: "",
        },
      }),
    );
    expect(
      host.mapToolCall({
        callId: "call-2",
        toolName: "unrelated",
        args: {},
        status: "completed",
        result,
      }),
    ).toBeUndefined();

    const mapper = new PiHistoryMapper("pi");
    const events = await mapper.mapMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: args }],
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "subagent",
        content: [{ type: "text", text: "Found two files" }],
      },
    ]);
    const completed = events.find(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.status === "completed",
    );
    expect(
      completed?.type === "timeline" && completed.item.type === "tool_call"
        ? completed.item.detail
        : null,
    ).toEqual(live?.detail);
    expect(parseToolArgs("subagent", args).toolName).toBe("subagent");
  });
});
