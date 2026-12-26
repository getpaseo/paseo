import { describe, expect, it } from "vitest";
import {
  INITIAL_TERMINAL_CONNECTION,
  isQueueableTerminalData,
  MAX_PENDING_TERMINAL_INPUT_QUEUE,
  resolveTerminalConnectionView,
  TerminalConnectionSession,
  updateTerminalConnection,
  type TerminalConnectionEvent,
  type TerminalConnectionHostSnapshot,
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
  hasClient = true,
) {
  const connection = events.reduce(updateTerminalConnection, INITIAL_TERMINAL_CONNECTION);
  return resolveTerminalConnectionView({
    connection,
    isConnected,
    isConnectionRefused,
    hasClient,
    pendingPhase,
  });
}

function syncOnline<T>(
  session: TerminalConnectionSession<T>,
  overrides: Partial<TerminalConnectionHostSnapshot> = {},
) {
  session.sync({
    streamKey: "srv:ws:t1",
    isConnected: true,
    hasClient: true,
    pendingPhase: null,
    ...overrides,
  });
}

describe("terminal connection", () => {
  it("shows a first attach as attaching and queues early typing until live and client-ready", () => {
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
    expect(viewAfter([released, attaching, attached], true, false, null, false).inputMode).toBe(
      "queue",
    );
  });

  it("queues typing while pending online, drops offline, and resets cleanly after offline start", () => {
    expect(viewAfter([], true, false, "waiting")).toMatchObject({
      isAttaching: true,
      acceptsInput: true,
      inputMode: "queue",
    });
    expect(viewAfter([], true, false, "creating")).toMatchObject({
      isAttaching: true,
      acceptsInput: true,
      inputMode: "queue",
    });
    expect(viewAfter([], false, false, "waiting")).toMatchObject({
      isReconnecting: true,
      acceptsInput: false,
      inputMode: "drop",
    });
    expect(viewAfter([], false, true, "waiting")).toMatchObject({
      isReconnecting: false,
      acceptsInput: false,
      inputMode: "drop",
    });
    expect(viewAfter([disconnected, reset, attaching], true, false, null)).toMatchObject({
      isReconnecting: false,
      isAttaching: true,
      inputMode: "queue",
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
    expect(viewAfter([...drop, attaching, attached])).toMatchObject({
      isReconnecting: false,
      acceptsInput: true,
      inputMode: "send",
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
    expect(viewAfter([...gone, released, attaching])).toEqual(silent);
    expect(viewAfter([...gone, attaching, missing])).toEqual(silent);
    expect(viewAfter([disconnected, attaching, exited])).toEqual(silent);
    expect(viewAfter([attaching, attached, exited])).toEqual(silent);
  });

  it("hides the reconnecting pill and keeps input disabled when the host refuses the connection", () => {
    expect(viewAfter([attaching, attached, disconnected], false, true)).toMatchObject({
      isReconnecting: false,
      acceptsInput: false,
      inputMode: "drop",
    });
    expect(viewAfter([attaching], false, true)).toMatchObject({
      isReconnecting: false,
      acceptsInput: false,
      inputMode: "drop",
    });
  });

  it("reports every other failure and keeps the view read-only", () => {
    expect(viewAfter([attaching, missing])).toMatchObject({
      acceptsInput: false,
      inputMode: "drop",
      error: "Terminal not found",
    });
    expect(viewAfter([disconnected, attaching, failed("Snapshot read failed")])).toMatchObject({
      acceptsInput: false,
      inputMode: "drop",
      error: "Snapshot read failed",
    });
  });
});

describe("TerminalConnectionSession", () => {
  it("queues typing while starting/attaching and flushes FIFO once live and client-ready", () => {
    const delivered: string[] = [];
    const session = new TerminalConnectionSession<string>({
      deliver: (entry) => delivered.push(entry),
    });

    syncOnline(session, { pendingPhase: "creating" });
    expect([session.submit("l"), session.submit("s")]).toEqual(["queued", "queued"]);

    syncOnline(session, { hasClient: false });
    session.dispatch(attaching);
    expect(session.submit("\r")).toBe("queued");
    session.dispatch(attached);
    expect(delivered).toEqual([]);

    syncOnline(session);
    expect(delivered).toEqual(["l", "s", "\r"]);
    expect(session.submit("pwd\r")).toBe("sent");
    expect(delivered).toEqual(["l", "s", "\r", "pwd\r"]);
  });

  it("drops and clears queued input on disconnect, stream switch, and dispose", () => {
    const delivered: string[] = [];
    const session = new TerminalConnectionSession<string>({
      deliver: (entry) => delivered.push(entry),
    });

    syncOnline(session, { pendingPhase: "creating" });
    expect(session.submit("stale-1")).toBe("queued");

    syncOnline(session, { isConnected: false, hasClient: false, pendingPhase: "waiting" });
    expect(session.queuedCount).toBe(0);
    expect(session.submit("offline-drop")).toBe("dropped");

    syncOnline(session);
    session.dispatch(attached);
    expect(delivered).toEqual([]);

    syncOnline(session, { streamKey: "srv:ws:t2", pendingPhase: "creating" });
    expect(session.submit("old-tab")).toBe("queued");
    syncOnline(session, { streamKey: "srv:ws:t3" });
    expect(session.queuedCount).toBe(0);
    session.dispatch(attached);
    expect(delivered).toEqual([]);

    syncOnline(session, { streamKey: "srv:ws:t4", pendingPhase: "creating" });
    expect(session.submit("before-unmount")).toBe("queued");
    session.dispose();
    expect(session.queuedCount).toBe(0);
  });

  it("caps queued early typing at 512 entries", () => {
    const delivered: number[] = [];
    const session = new TerminalConnectionSession<number>({
      deliver: (entry) => delivered.push(entry),
    });
    syncOnline(session, { pendingPhase: "creating" });

    for (let i = 0; i < MAX_PENDING_TERMINAL_INPUT_QUEUE; i += 1) {
      expect(session.submit(i)).toBe("queued");
    }
    expect(session.submit(999)).toBe("dropped");

    syncOnline(session);
    session.dispatch(attached);
    expect(delivered).toHaveLength(512);
    expect([delivered[0], delivered[511]]).toEqual([0, 511]);
  });

  it("drops multiline IME/clipboard commits during startup while keeping typing, single-line commits, and Enter", () => {
    const delivered: string[] = [];
    const session = new TerminalConnectionSession<string>({
      deliver: (entry) => delivered.push(entry),
      canQueue: isQueueableTerminalData,
    });
    syncOnline(session, { pendingPhase: "creating" });

    expect(session.submit("echo ")).toBe("queued");
    expect(session.submit("ok")).toBe("queued");
    expect(session.submit("\r")).toBe("queued");
    expect(session.submit("\n")).toBe("queued");
    expect(session.submit("echo pasted\recho run\r")).toBe("dropped");
    expect(session.submit("rm -rf /tmp/x\n")).toBe("dropped");

    syncOnline(session);
    session.dispatch(attached);
    expect(delivered).toEqual(["echo ", "ok", "\r", "\n"]);
    expect(session.submit("live\r")).toBe("sent");
  });
});
