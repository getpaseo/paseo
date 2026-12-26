import { resolveTerminalRestoreOptions } from "./terminal-restore-options";
import type { SessionOutboundMessage, SubscribeTerminalRequest } from "@getpaseo/protocol/messages";
import { DaemonRpcError } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import type { TerminalReplayCommitResult } from "@/components/terminal-emulator-contract";
import {
  TerminalStreamController,
  type TerminalStreamControllerClient,
  type TerminalStreamControllerStatus,
} from "./terminal-stream-controller";
import { releasable } from "@/test/releasable";

function terminalOutput(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

type StreamEvent = import("@getpaseo/client").TerminalStreamEvent;
type TerminalStreamEvent = StreamEvent extends infer Event
  ? Event extends StreamEvent
    ? Omit<Event, "subscriptionId">
    : never
  : never;

class FakeTerminalStreamClient implements TerminalStreamControllerClient {
  private readonly updates = new Set<(message: SessionOutboundMessage) => void>();
  emitUpdate(message: SessionOutboundMessage): void {
    for (const receive of this.updates) receive(message);
  }
  private readonly listeners = new Set<(event: TerminalStreamEvent) => void>();
  public subscribeCalls: Array<{ terminalId: string; options?: unknown }> = [];
  public unsubscribeCalls: string[] = [];
  public resizeCalls: Array<{
    terminalId: string;
    rows: number;
    cols: number;
    intent?: "claim" | "update";
  }> = [];
  public nextSubscribeResults: Array<{ terminalId: string; error?: string | null }> = [];

  observeTerminal: TerminalStreamControllerClient["observeTerminal"] = (
    terminalId,
    receive,
    options,
  ) => {
    this.subscribeCalls.push({ terminalId, ...(options ? { options } : {}) });
    const result = this.nextSubscribeResults.shift();
    if (!result) throw new Error("Missing fake subscribe result");
    const subscriptionId = `terminal-${this.subscribeCalls.length}`;
    const listener = (event: TerminalStreamEvent) => {
      if (event.terminalId === terminalId) receive({ ...event, subscriptionId });
    };
    this.listeners.add(listener);
    const ready = result.error
      ? Promise.reject(
          new DaemonRpcError({
            requestId: subscriptionId,
            requestType: "subscribe_terminal_request",
            error: result.error,
          }),
        )
      : Promise.resolve({
          terminalId,
          subscriptionId,
          slot: this.subscribeCalls.length,
          error: null,
          requestId: subscriptionId,
        });
    return {
      subscriptionId,
      ready,
      subscribe: (observer) => {
        this.updates.add(observer.update);
        return () => {
          this.updates.delete(observer.update);
        };
      },
      ...releasable(() => {
        this.listeners.delete(listener);
        this.unsubscribeCalls.push(terminalId);
      }),
    };
  };

  sendTerminalInput(
    terminalId: string,
    message: { type: "resize"; rows: number; cols: number; intent?: "claim" | "update" },
  ): void {
    this.resizeCalls.push({
      terminalId,
      rows: message.rows,
      cols: message.cols,
      ...(message.intent ? { intent: message.intent } : {}),
    });
  }

  emit(event: TerminalStreamEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

interface ReplayCommitHandle {
  finish(result: TerminalReplayCommitResult): void;
  reject(error: Error): void;
}

function createHarness(input?: {
  client?: FakeTerminalStreamClient;
  replayCommit?: "auto" | "manual" | "unmounted";
  getRestoreOptions?: () => SubscribeTerminalRequest["restore"] | undefined;
}) {
  const client = input?.client ?? new FakeTerminalStreamClient();
  const replayCommit = input?.replayCommit ?? "auto";
  const outputs: Array<{ terminalId: string; data: Uint8Array }> = [];
  const replays: import("@getpaseo/client").TerminalReplayEvent[] = [];
  const statuses: TerminalStreamControllerStatus[] = [];
  const exits: string[] = [];
  const statusWaiters = new Set<() => void>();
  const pendingReplays: ReplayCommitHandle[] = [];
  const replayWaiters = new Set<() => void>();

  const controller = new TerminalStreamController({
    client,
    getRestoreOptions: input?.getRestoreOptions,
    onReplay: ({ replay }) => {
      replays.push(replay);
      if (replay.type !== "end") return;
      if (replayCommit === "unmounted") return undefined;
      if (replayCommit === "auto") return Promise.resolve("committed");
      return new Promise<TerminalReplayCommitResult>((resolve, reject) => {
        pendingReplays.push({ finish: resolve, reject });
        for (const wake of replayWaiters) wake();
        replayWaiters.clear();
      });
    },
    onExit: (terminalId) => exits.push(terminalId),
    getPreferredSize: () => ({ rows: 24, cols: 80 }),
    onOutput: (output) => {
      outputs.push(output);
    },
    onStatusChange: (status) => {
      statuses.push(status);
      for (const wake of statusWaiters) wake();
      statusWaiters.clear();
    },
  });

  async function waitForStatus(
    predicate: (status: TerminalStreamControllerStatus) => boolean,
  ): Promise<TerminalStreamControllerStatus> {
    while (true) {
      const latest = statuses.at(-1);
      if (latest && predicate(latest)) return latest;
      await new Promise<void>((resolve) => statusWaiters.add(resolve));
    }
  }

  async function waitForReplay(): Promise<ReplayCommitHandle> {
    while (pendingReplays.length === 0) {
      await new Promise<void>((resolve) => replayWaiters.add(resolve));
    }
    return pendingReplays.shift()!;
  }

  return { client, controller, outputs, replays, statuses, exits, waitForStatus, waitForReplay };
}

function drainTasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("terminal-stream-controller", () => {
  it("subscribes, resizes, and forwards replay/output events", async () => {
    const harness = createHarness();
    harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });

    harness.controller.setTerminal({ terminalId: "term-1" });
    const replay: import("@getpaseo/client").TerminalReplayEvent[] = [
      { type: "begin", rows: 24, cols: 80, retainedHistoryLines: 400 },
      { type: "data", data: terminalOutput("hello") },
      { type: "end" },
    ];
    for (const event of replay)
      harness.client.emit({ terminalId: "term-1", type: "replay", replay: event });
    const attached = await harness.waitForStatus((status) => status.status === "attached");

    const outputData = terminalOutput(" world");
    harness.client.emit({
      terminalId: "term-1",
      type: "output",
      data: outputData,
    });

    expect(harness.client.subscribeCalls).toEqual([{ terminalId: "term-1" }]);
    expect(harness.client.resizeCalls).toEqual([
      { terminalId: "term-1", rows: 24, cols: 80, intent: "claim" },
    ]);
    expect(harness.replays).toEqual(replay);
    expect(harness.outputs[0]?.data).toBe(outputData);
    expect(harness.outputs).toEqual([{ terminalId: "term-1", data: terminalOutput(" world") }]);
    expect(attached).toEqual({ status: "attached", terminalId: "term-1" });
  });

  it("delivers a replay whole, and drops one the connection cut short", async () => {
    const harness = createHarness();
    harness.client.nextSubscribeResults.push({ terminalId: "term-1" }, { terminalId: "term-1" });
    const begin = { type: "begin", rows: 24, cols: 80 } as const;
    const data = { type: "data", data: terminalOutput("restored") } as const;
    const end = { type: "end" } as const;
    const emit = (replay: import("@getpaseo/client").TerminalReplayEvent) =>
      harness.client.emit({ terminalId: "term-1", type: "replay", replay });

    harness.controller.setTerminal({ terminalId: "term-1" });
    emit(begin);
    emit(data);
    harness.controller.setTerminal({ terminalId: null });
    harness.controller.setTerminal({ terminalId: "term-1" });
    expect(harness.replays).toEqual([]);

    emit(begin);
    emit(data);
    expect(harness.replays).toEqual([]);
    emit(end);
    expect(harness.replays).toEqual([begin, data, end]);
    await harness.waitForStatus((status) => status.status === "attached");
  });

  it("stays attaching after subscribe resolves until the replay commits", async () => {
    const harness = createHarness({ replayCommit: "manual" });
    harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });

    harness.controller.setTerminal({ terminalId: "term-1" });
    await drainTasks();
    expect(harness.statuses.at(-1)).toEqual({ status: "attaching", terminalId: "term-1" });

    harness.client.emit({ terminalId: "term-1", type: "replay", replay: { type: "begin" } });
    harness.client.emit({
      terminalId: "term-1",
      type: "replay",
      replay: { type: "data", data: terminalOutput("new prompt") },
    });
    expect(harness.statuses.at(-1)).toEqual({ status: "attaching", terminalId: "term-1" });

    harness.client.emit({ terminalId: "term-1", type: "replay", replay: { type: "end" } });
    const commit = await harness.waitForReplay();
    await drainTasks();
    expect(harness.statuses.at(-1)).toEqual({ status: "attaching", terminalId: "term-1" });

    commit.finish("committed");
    expect(await harness.waitForStatus((status) => status.status === "attached")).toEqual({
      status: "attached",
      terminalId: "term-1",
    });
    harness.controller.dispose();
  });

  it("keeps attach pending when the renderer discards or rejects a replay, or is unmounted", async () => {
    for (const outcome of ["discarded", "rejected", "unmounted"] as const) {
      const harness = createHarness({
        replayCommit: outcome === "unmounted" ? "unmounted" : "manual",
      });
      harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });

      harness.controller.setTerminal({ terminalId: "term-1" });
      harness.client.emit({ terminalId: "term-1", type: "replay", replay: { type: "begin" } });
      harness.client.emit({ terminalId: "term-1", type: "replay", replay: { type: "end" } });

      if (outcome !== "unmounted") {
        const commit = await harness.waitForReplay();
        if (outcome === "discarded") commit.finish("discarded");
        else commit.reject(new Error("renderer torn down"));
      }
      await drainTasks();

      expect(harness.statuses.at(-1)).toEqual({ status: "attaching", terminalId: "term-1" });
      harness.controller.dispose();
    }
  });

  it("ignores a stale replay commit after detaching or disposing", async () => {
    for (const action of ["detach", "dispose"] as const) {
      const harness = createHarness({ replayCommit: "manual" });
      harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });

      harness.controller.setTerminal({ terminalId: "term-1" });
      harness.client.emit({ terminalId: "term-1", type: "replay", replay: { type: "begin" } });
      harness.client.emit({ terminalId: "term-1", type: "replay", replay: { type: "end" } });
      const commit = await harness.waitForReplay();

      if (action === "detach") harness.controller.setTerminal({ terminalId: null });
      else harness.controller.dispose();
      commit.finish("committed");
      await drainTasks();

      expect(harness.statuses.at(-1)).toEqual({ status: "idle" });
      harness.controller.dispose();
    }
  });

  it("clears attaching on subscribe response when restore mode is live", async () => {
    const harness = createHarness({ getRestoreOptions: () => ({ mode: "live" }) });
    harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });

    harness.controller.setTerminal({ terminalId: "term-1" });
    expect(await harness.waitForStatus((status) => status.status === "attached")).toEqual({
      status: "attached",
      terminalId: "term-1",
    });
    harness.controller.dispose();
  });

  it("classifies missing terminals and other subscribe failures without retrying", async () => {
    const harness = createHarness();
    harness.client.nextSubscribeResults.push(
      { terminalId: "term-1", error: "Terminal not found" },
      { terminalId: "term-2", error: "network disconnected" },
    );

    harness.controller.setTerminal({ terminalId: "term-1" });
    expect(await harness.waitForStatus((status) => status.status === "missing")).toEqual({
      status: "missing",
      terminalId: "term-1",
      error: "Terminal not found",
    });

    harness.controller.setTerminal({ terminalId: "term-2" });
    expect(await harness.waitForStatus((status) => status.status === "failed")).toEqual({
      status: "failed",
      terminalId: "term-2",
      error: "network disconnected",
    });
    expect(harness.client.subscribeCalls).toEqual([
      { terminalId: "term-1" },
      { terminalId: "term-2" },
    ]);
  });

  it("treats terminal exit as final without reporting an error", async () => {
    const harness = createHarness();
    harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });

    harness.controller.setTerminal({ terminalId: "term-1" });
    harness.controller.handleTerminalExit({ terminalId: "term-1" });

    expect(harness.client.subscribeCalls).toEqual([{ terminalId: "term-1" }]);
    expect(harness.statuses.at(-1)).toEqual({ status: "exited", terminalId: "term-1" });
  });

  it("requests configured restore options and forwards restore output", async () => {
    const harness = createHarness({
      getRestoreOptions: () => ({
        mode: "visible-snapshot",
        scrollbackLines: 200,
        size: { rows: 24, cols: 80 },
      }),
    });
    harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });

    harness.controller.setTerminal({ terminalId: "term-1" });
    const restoreData = terminalOutput("restored");
    const replay: import("@getpaseo/client").TerminalReplayEvent[] = [
      { type: "begin" },
      { type: "data", data: restoreData },
      { type: "end" },
    ];
    for (const event of replay)
      harness.client.emit({ terminalId: "term-1", type: "replay", replay: event });
    await harness.waitForStatus((status) => status.status === "attached");
    harness.controller.dispose();

    expect(harness.client.subscribeCalls).toEqual([
      {
        terminalId: "term-1",
        options: {
          restore: {
            mode: "visible-snapshot",
            scrollbackLines: 200,
            size: { rows: 24, cols: 80 },
          },
        },
      },
    ]);
    expect(harness.client.resizeCalls).toEqual([
      { terminalId: "term-1", rows: 24, cols: 80, intent: "claim" },
    ]);
    expect(harness.replays).toEqual(replay);
    expect(harness.outputs).toEqual([]);
  });

  it("unsubscribes when switching terminals and on dispose", async () => {
    const harness = createHarness();
    harness.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });
    harness.client.nextSubscribeResults.push({ terminalId: "term-2", error: null });

    harness.controller.setTerminal({ terminalId: "term-1" });
    harness.controller.setTerminal({ terminalId: "term-2" });
    harness.controller.dispose();

    expect(harness.client.unsubscribeCalls).toEqual(["term-1", "term-2"]);
    expect(harness.statuses.at(-1)).toEqual({ status: "idle" });
  });
});

it("reports observation failure without declaring the PTY exited, then allows reattach", async () => {
  const h = createHarness();
  h.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });
  h.controller.setTerminal({ terminalId: "term-1" });
  h.client.emitUpdate({
    type: "terminal_stream_exit",
    payload: { terminalId: "term-1", subscriptionId: "terminal-1", error: "Snapshot read failed" },
  });
  expect(h.statuses.at(-1)).toEqual({
    status: "failed",
    terminalId: "term-1",
    error: "Snapshot read failed",
  });
  expect(h.exits).toEqual([]);
  expect(h.client.unsubscribeCalls).toEqual(["term-1"]);
  h.client.nextSubscribeResults.push({ terminalId: "term-1", error: null });
  h.controller.setTerminal({ terminalId: "term-1" });
  h.client.emit({ terminalId: "term-1", type: "output", data: terminalOutput("STILL ALIVE") });
  expect(h.outputs).toHaveLength(1);
  expect(h.statuses.at(-1)).toEqual({ status: "attaching", terminalId: "term-1" });
  h.controller.dispose();
});

it("does not resize or attach on a JSON-era host and reports the required update", () => {
  const harness = createHarness({
    getRestoreOptions: () =>
      resolveTerminalRestoreOptions({
        supportsTerminalRestoreModes: false,
        scrollbackLines: 10000,
        canClaimSize: true,
        size: { rows: 24, cols: 40 },
      }),
  });
  harness.controller.setTerminal({ terminalId: "old-host-terminal" });
  expect(harness.client.subscribeCalls).toEqual([]);
  expect(harness.client.resizeCalls).toEqual([]);
  expect(harness.statuses.at(-1)).toEqual({
    status: "failed",
    terminalId: "old-host-terminal",
    error: "Update the host to view terminals.",
  });
});
