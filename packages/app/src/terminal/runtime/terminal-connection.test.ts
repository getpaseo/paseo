import { describe, expect, it } from "vitest";
import {
  INITIAL_TERMINAL_CONNECTION,
  MAX_PENDING_TERMINAL_INPUT_QUEUE,
  resolveTerminalConnectionView,
  TerminalInputQueue,
  updateTerminalConnection,
  type TerminalConnectionEvent,
  type TerminalPendingPhase,
} from "./terminal-connection";

const ID = "terminal-1";
const reset: TerminalConnectionEvent = { type: "reset" };
const disconnected: TerminalConnectionEvent = { type: "disconnected" };
const released = stream({ status: "idle" });
const attaching = stream({ status: "attaching", terminalId: ID });
const attached = stream({ status: "attached", terminalId: ID });
const exited = stream({ status: "exited", terminalId: ID });
const missing = stream({ status: "missing", terminalId: ID, error: "Terminal not found" });
const failed = (error: string) => stream({ status: "failed", terminalId: ID, error });

function stream(
  status: Extract<TerminalConnectionEvent, { type: "stream" }>["stream"],
): TerminalConnectionEvent {
  return { type: "stream", stream: status };
}

function viewAfter(
  events: TerminalConnectionEvent[],
  isConnected = true,
  isConnectionRefused = false,
  pendingPhase: TerminalPendingPhase | null = null,
) {
  const connection = events.reduce(updateTerminalConnection, INITIAL_TERMINAL_CONNECTION);
  return resolveTerminalConnectionView({
    connection,
    isConnected,
    isConnectionRefused,
    pendingPhase,
  });
}

describe("terminal connection", () => {
  it("shows a first attach as attaching and queues early typing until live", () => {
    expect(viewAfter([released, attaching])).toEqual({
      isReconnecting: false,
      isAttaching: true,
      acceptsInput: true,
      inputMode: "queue",
      error: null,
    });
    expect(viewAfter([released, attaching, attached])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: true,
      inputMode: "send",
      error: null,
    });
  });

  it("queues typing while a pending creation is waiting or creating online, and drops when offline or failed", () => {
    expect(viewAfter([], true, false, "waiting")).toEqual({
      isReconnecting: false,
      isAttaching: true,
      acceptsInput: true,
      inputMode: "queue",
      error: null,
    });
    expect(viewAfter([], true, false, "creating")).toEqual({
      isReconnecting: false,
      isAttaching: true,
      acceptsInput: true,
      inputMode: "queue",
      error: null,
    });
    expect(viewAfter([], false, false, "waiting")).toEqual({
      isReconnecting: true,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    });
    expect(viewAfter([], false, true, "waiting")).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    });
    expect(viewAfter([], true, false, "failed")).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    });
    // Reset keeps an offline-started terminal out of reconnecting once creation finishes online.
    expect(viewAfter([disconnected, reset, attaching], true, false, null)).toEqual({
      isReconnecting: false,
      isAttaching: true,
      acceptsInput: true,
      inputMode: "queue",
      error: null,
    });
  });

  it("reconnects from the drop until an attach settles, without the attach overlay, dropping typing", () => {
    const reconnecting = {
      isReconnecting: true,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    };
    const drop = [attaching, attached, released, disconnected];
    expect(viewAfter(drop, false)).toEqual(reconnecting);
    expect(viewAfter(drop)).toEqual(reconnecting);
    expect(viewAfter([...drop, attaching])).toEqual(reconnecting);
    expect(viewAfter([...drop, attaching, released, attaching])).toEqual(reconnecting);
    expect(viewAfter([...drop, attaching, attached])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: true,
      inputMode: "send",
      error: null,
    });
  });

  it("reconnects as soon as the host drops, before the stream reports anything", () => {
    expect(viewAfter([attaching, attached], false)).toMatchObject({
      isReconnecting: true,
      acceptsInput: false,
      inputMode: "drop",
    });
    expect(viewAfter([attaching, failed("Connection closed")], false)).toMatchObject({
      isReconnecting: true,
      inputMode: "drop",
      error: null,
    });
  });

  it("says nothing about a terminal that ended while the host was away or exited normally", () => {
    const gone = [disconnected, attaching, missing];
    const silent = {
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    };
    expect(viewAfter(gone)).toEqual(silent);
    // Its tab can be left and shown again before it closes, which attaches once more.
    expect(viewAfter([...gone, released, attaching])).toEqual(silent);
    expect(viewAfter([...gone, attaching, missing])).toEqual(silent);
    // Normal PTY exit in flight during reconnect or while live never flashes an error.
    expect(viewAfter([disconnected, attaching, exited])).toEqual(silent);
    expect(viewAfter([attaching, attached, exited])).toEqual(silent);
  });

  it("hides the reconnecting pill and keeps input disabled when the host refuses the connection", () => {
    expect(viewAfter([attaching, attached, disconnected], false, true)).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    });
    expect(viewAfter([attaching], false, true)).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: null,
    });
  });

  it("reports every other failure and keeps the view read-only", () => {
    expect(viewAfter([attaching, missing])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: "Terminal not found",
    });
    expect(viewAfter([disconnected, attaching, failed("Snapshot read failed")])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      inputMode: "drop",
      error: "Snapshot read failed",
    });
  });
});

describe("TerminalInputQueue", () => {
  it("preserves FIFO order on drain and clears cleanly", () => {
    const queue = new TerminalInputQueue<string>();
    expect(queue.enqueue("a")).toBe(true);
    expect(queue.enqueue("b")).toBe(true);
    expect(queue.size).toBe(2);
    expect(queue.drain()).toEqual(["a", "b"]);
    expect(queue.size).toBe(0);
    expect(queue.drain()).toEqual([]);

    queue.enqueue("stale");
    queue.clear();
    expect(queue.drain()).toEqual([]);
  });

  it("caps queued early typing at 512 entries", () => {
    const queue = new TerminalInputQueue<number>();
    for (let i = 0; i < MAX_PENDING_TERMINAL_INPUT_QUEUE; i += 1) {
      expect(queue.enqueue(i)).toBe(true);
    }
    expect(queue.enqueue(999)).toBe(false);
    const drained = queue.drain();
    expect(drained).toHaveLength(512);
    expect(drained[0]).toBe(0);
    expect(drained[511]).toBe(511);
  });
});
