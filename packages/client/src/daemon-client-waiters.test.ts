import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DaemonClient,
  DaemonConnectionError,
  type DaemonClientTrace,
  type DaemonTransport,
} from "./daemon-client";

function createMockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function createMockTransport() {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  let onMessage: (data: unknown) => void = () => {};
  let onOpen: () => void = () => {};
  let onClose: (_event?: unknown) => void = () => {};

  const transport: DaemonTransport = {
    send: (data) => {
      sent.push(data);
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as { type?: string };
      if (frame.type === "ping") {
        onMessage(JSON.stringify({ type: "pong" }));
      }
    },
    close: () => {},
    onMessage: (handler) => {
      onMessage = (data) => handler(data, typeof data !== "string");
      return () => {};
    },
    onOpen: (handler) => {
      onOpen = handler;
      return () => {};
    },
    onClose: (handler) => {
      onClose = handler;
      return () => {};
    },
    onError: () => () => {},
  };

  return {
    transport,
    sent,
    triggerOpen: () => {
      onOpen();
      onMessage(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_waiters_test",
              hostname: "test-host",
              version: "1.0.0",
              features: { ownedSubscriptions: true },
            },
          },
        }),
      );
    },
    triggerMessage: (data: unknown) => onMessage(data),
    triggerClose: (event?: unknown) => onClose(event),
  };
}

function wrapSessionMessage(message: unknown): string {
  return JSON.stringify({ type: "session", message });
}

function makeCheckoutStatusResponse(params: {
  requestId: string;
  cwd: string;
  currentBranch?: string | null;
}) {
  return wrapSessionMessage({
    type: "checkout_status_response",
    payload: {
      cwd: params.cwd,
      error: null,
      requestId: params.requestId,
      isGit: true,
      isPaseoOwnedWorktree: false,
      repoRoot: params.cwd,
      currentBranch: params.currentBranch ?? "main",
      isDirty: false,
      baseRef: "main",
      aheadBehind: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      remoteUrl: null,
    },
  });
}

interface InternalWaiterState {
  waiters: Set<{ requestId?: string; submitted: boolean }>;
  waitersByRequestId: Map<string, unknown>;
  generalWaiters: Set<unknown>;
  pendingSendQueue: Set<unknown>;
  waitForWithCancel: <T>(
    predicate: (msg: unknown) => T | null,
    timeout?: number,
    options?: { requestId?: string; requestType?: string },
  ) => { promise: Promise<T>; cancel: (error: Error) => void };
  rejectWaitersForRequestId: (requestId: string, error: Error) => void;
  sendSessionPayload: (payload: unknown) => Promise<void>;
}

const clients: DaemonClient[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const client of clients.splice(0)) {
    await client.close().catch(() => undefined);
  }
});

describe("DaemonClient waiter indexing, pendingSendQueue, and trace guards", () => {
  test("resolves 50 concurrent RPC waiters across a 1,000-message agent_stream burst without leaking waiters", async () => {
    const logger = createMockLogger();
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_waiters_burst",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    let streamEvents = 0;
    const unsubscribe = client.subscribe((event) => {
      if (event.type === "agent_stream") {
        streamEvents += 1;
      }
    });

    const rpcCount = 50;
    const rpcPromises = Array.from({ length: rpcCount }, (_, index) =>
      client.getCheckoutStatus(`/tmp/repo-${index}`),
    );

    const sentRequests = mock.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map(
        (raw) =>
          JSON.parse(raw) as {
            type?: string;
            message?: { type?: string; requestId?: string; cwd?: string };
          },
      )
      .filter(
        (frame) => frame.type === "session" && frame.message?.type === "checkout_status_request",
      );

    expect(sentRequests).toHaveLength(rpcCount);

    const internal = client as unknown as InternalWaiterState;
    expect(internal.waiters.size).toBe(rpcCount);
    expect(internal.waitersByRequestId.size).toBe(rpcCount);
    expect(internal.generalWaiters.size).toBe(0);

    // Interleave 1,000 agent_stream messages with the 50 correlated responses (in reverse order).
    const streamCount = 1_000;
    for (let i = 0; i < streamCount; i++) {
      mock.triggerMessage(
        wrapSessionMessage({
          type: "agent_stream",
          payload: {
            agentId: "agent-burst",
            timestamp: "2026-12-13T00:00:00.000Z",
            seq: i + 1,
            epoch: "epoch-1",
            event: { type: "turn_completed", provider: "codex" },
          },
        }),
      );
      if (i % 20 === 19) {
        const respIdx = rpcCount - 1 - Math.floor(i / 20);
        const req = sentRequests[respIdx]!.message!;
        mock.triggerMessage(
          makeCheckoutStatusResponse({
            requestId: req.requestId!,
            cwd: req.cwd!,
            currentBranch: `branch-${respIdx}`,
          }),
        );
      }
    }

    const results = await Promise.all(rpcPromises);
    unsubscribe();

    expect(streamEvents).toBe(streamCount);
    expect(results).toHaveLength(rpcCount);
    for (let i = 0; i < rpcCount; i++) {
      expect(results[i]!.currentBranch).toBe(`branch-${i}`);
    }
    expect(internal.waiters.size).toBe(0);
    expect(internal.waitersByRequestId.size).toBe(0);
    expect(internal.generalWaiters.size).toBe(0);
  });

  test("handles duplicate requestId waiters for submission flags, ordered resolution, bucket collapse, and disconnect outcome", async () => {
    const logger = createMockLogger();
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_waiters_dup",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const internal = client as unknown as InternalWaiterState;
    const resolutionOrder: string[] = [];

    const first = internal.waitForWithCancel<string>(
      (msg) => {
        const m = msg as { type: string; payload?: { requestId?: string } };
        return m.type === "checkout_status_response" && m.payload?.requestId === "dup-req-1"
          ? "first"
          : null;
      },
      30_000,
      { requestId: "dup-req-1" },
    );
    const second = internal.waitForWithCancel<string>(
      (msg) => {
        const m = msg as { type: string; payload?: { requestId?: string } };
        return m.type === "checkout_status_response" && m.payload?.requestId === "dup-req-1"
          ? "second"
          : null;
      },
      30_000,
      { requestId: "dup-req-1" },
    );

    const p1 = first.promise.then((val) => {
      resolutionOrder.push(val);
      return val;
    });
    const p2 = second.promise.then((val) => {
      resolutionOrder.push(val);
      return val;
    });

    // Bucket should hold a Set of 2 waiters for "dup-req-1".
    expect(internal.waitersByRequestId.get("dup-req-1")).toBeInstanceOf(Set);
    expect(internal.waiters.size).toBe(2);

    // sendSessionPayload should mark BOTH waiters submitted.
    await internal.sendSessionPayload({
      type: "checkout_status_request",
      cwd: "/tmp/dup",
      requestId: "dup-req-1",
    });
    for (const waiter of internal.waiters) {
      expect(waiter.submitted).toBe(true);
    }

    mock.triggerMessage(
      makeCheckoutStatusResponse({
        requestId: "dup-req-1",
        cwd: "/tmp/dup",
      }),
    );

    await expect(Promise.all([p1, p2])).resolves.toEqual(["first", "second"]);
    expect(resolutionOrder).toEqual(["first", "second"]);
    expect(internal.waiters.size).toBe(0);
    expect(internal.waitersByRequestId.size).toBe(0);

    // Bucket collapse: register two waiters with same requestId, cancel one, verify remaining still
    // receives submitted flag and produces outcome="unknown" on connection loss.
    const dupA = internal.waitForWithCancel<string>(() => null, 30_000, {
      requestId: "dup-req-2",
    });
    const dupB = internal.waitForWithCancel<string>(() => null, 30_000, {
      requestId: "dup-req-2",
    });
    dupA.cancel(new Error("cancelled A"));
    await expect(dupA.promise).rejects.toThrow("cancelled A");
    expect(internal.waitersByRequestId.get("dup-req-2")).not.toBeInstanceOf(Set);

    await internal.sendSessionPayload({
      type: "checkout_status_request",
      cwd: "/tmp/dup2",
      requestId: "dup-req-2",
    });
    mock.triggerClose({ code: 1006, reason: "lost" });
    await expect(dupB.promise).rejects.toSatisfy(
      (err: unknown) => err instanceof DaemonConnectionError && err.outcome === "unknown",
    );
    expect(internal.waiters.size).toBe(0);
    expect(internal.waitersByRequestId.size).toBe(0);
  });

  test("rejectWaitersForRequestId rejects single and duplicate waiters for that requestId without affecting others", async () => {
    const logger = createMockLogger();
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_waiters_reject",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const internal = client as unknown as InternalWaiterState;
    const single = internal.waitForWithCancel<string>(() => null, 30_000, {
      requestId: "req-single",
    });
    const dup1 = internal.waitForWithCancel<string>(() => null, 30_000, { requestId: "req-dup" });
    const dup2 = internal.waitForWithCancel<string>(() => null, 30_000, { requestId: "req-dup" });
    const keeper = internal.waitForWithCancel<string>(
      (msg) => {
        const m = msg as { type: string; payload?: { requestId?: string } };
        return m.type === "checkout_status_response" && m.payload?.requestId === "req-keep"
          ? "kept"
          : null;
      },
      30_000,
      { requestId: "req-keep" },
    );

    internal.rejectWaitersForRequestId("req-single", new Error("bad single"));
    await expect(single.promise).rejects.toThrow("bad single");

    internal.rejectWaitersForRequestId("req-dup", new Error("bad dup"));
    await expect(dup1.promise).rejects.toThrow("bad dup");
    await expect(dup2.promise).rejects.toThrow("bad dup");

    expect(internal.waiters.size).toBe(1);
    expect(internal.waitersByRequestId.size).toBe(1);

    mock.triggerMessage(
      makeCheckoutStatusResponse({
        requestId: "req-keep",
        cwd: "/tmp/keep",
      }),
    );
    await expect(keeper.promise).resolves.toBe("kept");
    expect(internal.waiters.size).toBe(0);
    expect(internal.waitersByRequestId.size).toBe(0);
  });

  test("resolves general (non-requestId) waiters alongside requestId-keyed waiters", async () => {
    const logger = createMockLogger();
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_waiters_general",
      logger,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const internal = client as unknown as InternalWaiterState;
    const rpcPromise = client.getCheckoutStatus("/tmp/general-test");
    const dictationPromise = client.startDictationStream("dict-1", "pcm16");

    expect(internal.waitersByRequestId.size).toBe(1);
    expect(internal.generalWaiters.size).toBe(2);

    mock.triggerMessage(
      wrapSessionMessage({
        type: "dictation_stream_ack",
        payload: { dictationId: "dict-1", ackSeq: -1 },
      }),
    );
    await expect(dictationPromise).resolves.toBeUndefined();
    expect(internal.generalWaiters.size).toBe(0);
    expect(internal.waitersByRequestId.size).toBe(1);

    const sentReq = mock.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map(
        (raw) =>
          JSON.parse(raw) as { type?: string; message?: { type?: string; requestId?: string } },
      )
      .find(
        (frame) => frame.type === "session" && frame.message?.type === "checkout_status_request",
      )!.message!;

    mock.triggerMessage(
      makeCheckoutStatusResponse({
        requestId: sentReq.requestId!,
        cwd: "/tmp/general-test",
        currentBranch: "main",
      }),
    );
    await expect(rpcPromise).resolves.toMatchObject({ currentBranch: "main" });
    expect(internal.waiters.size).toBe(0);
  });

  test("handles batch pendingSendQueue timeouts and preserves FIFO flush order for remaining sends", async () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const mock = createMockTransport();
    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_send_queue",
      logger,
      reconnect: { enabled: false },
      connectTimeoutMs: 120_000,
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    // Stay in "connecting" state.
    const connectPromise = client.connect();
    const internal = client as unknown as InternalWaiterState;

    // Queue 100 sends at t=0 (DEFAULT_SEND_QUEUE_TIMEOUT_MS = 60_000ms).
    const firstBatch: Array<Promise<unknown>> = [];
    for (let index = 0; index < 100; index += 1) {
      firstBatch.push(
        client.getCheckoutStatus(`/tmp/batch-a-${index}`).catch((error: unknown) => error),
      );
    }
    expect(internal.pendingSendQueue.size).toBe(100);

    // Advance 50_000ms and queue 5 more sends (will NOT time out yet at t=60_000ms).
    await vi.advanceTimersByTimeAsync(50_000);
    const secondBatch = Array.from({ length: 5 }, (_, index) =>
      client.getCheckoutStatus(`/tmp/batch-b-${index}`),
    );
    expect(internal.pendingSendQueue.size).toBe(105);

    // Advance 10_000ms -> first 100 time out and are removed in O(1), second 5 remain.
    await vi.advanceTimersByTimeAsync(10_000);
    const firstErrors = await Promise.all(firstBatch);
    for (const err of firstErrors) {
      expect(err).toBeInstanceOf(DaemonConnectionError);
      expect((err as DaemonConnectionError).code).toBe("DAEMON_REQUEST_TIMEOUT");
    }
    expect(internal.pendingSendQueue.size).toBe(5);

    // Now open the connection -> remaining 5 flush in exact FIFO order.
    mock.triggerOpen();
    await connectPromise;
    expect(internal.pendingSendQueue.size).toBe(0);

    const flushedCwds = mock.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map(
        (raw) =>
          JSON.parse(raw) as {
            type?: string;
            message?: { type?: string; cwd?: string; requestId?: string };
          },
      )
      .filter(
        (frame) => frame.type === "session" && frame.message?.type === "checkout_status_request",
      )
      .map((frame) => ({ cwd: frame.message!.cwd!, requestId: frame.message!.requestId! }));

    expect(flushedCwds.map((item) => item.cwd)).toEqual([
      "/tmp/batch-b-0",
      "/tmp/batch-b-1",
      "/tmp/batch-b-2",
      "/tmp/batch-b-3",
      "/tmp/batch-b-4",
    ]);

    for (const item of flushedCwds) {
      mock.triggerMessage(
        makeCheckoutStatusResponse({
          requestId: item.requestId,
          cwd: item.cwd,
        }),
      );
    }

    const secondResults = await Promise.all(secondBatch);
    expect(secondResults.map((r) => r.repoRoot)).toEqual([
      "/tmp/batch-b-0",
      "/tmp/batch-b-1",
      "/tmp/batch-b-2",
      "/tmp/batch-b-3",
      "/tmp/batch-b-4",
    ]);
  });

  test("skips trace metadata work when trace.isEnabled() is false and records sections when true", async () => {
    const logger = createMockLogger();
    const mock = createMockTransport();
    let enabled = false;
    const beginSection = vi.fn();
    const endSection = vi.fn();
    const trace: DaemonClientTrace = {
      isEnabled: () => enabled,
      beginSection,
      endSection,
    };

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_trace_guard",
      logger,
      trace,
      reconnect: { enabled: false },
      transportFactory: () => mock.transport,
    });
    clients.push(client);

    const connectPromise = client.connect();
    mock.triggerOpen();
    await connectPromise;

    const disabledReq = client.getCheckoutStatus("/tmp/trace-off");
    const offFrame = mock.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map(
        (raw) =>
          JSON.parse(raw) as { type?: string; message?: { type?: string; requestId?: string } },
      )
      .find(
        (frame) => frame.type === "session" && frame.message?.type === "checkout_status_request",
      )!.message!;
    mock.triggerMessage(
      makeCheckoutStatusResponse({
        requestId: offFrame.requestId!,
        cwd: "/tmp/trace-off",
      }),
    );
    await disabledReq;
    expect(beginSection).not.toHaveBeenCalled();
    expect(endSection).not.toHaveBeenCalled();

    enabled = true;
    const enabledReq = client.getCheckoutStatus("/tmp/trace-on");
    const onFrames = mock.sent
      .filter((raw): raw is string => typeof raw === "string")
      .map(
        (raw) =>
          JSON.parse(raw) as { type?: string; message?: { type?: string; requestId?: string } },
      )
      .filter(
        (frame) => frame.type === "session" && frame.message?.type === "checkout_status_request",
      );
    const onFrame = onFrames.at(-1)!.message!;
    mock.triggerMessage(
      makeCheckoutStatusResponse({
        requestId: onFrame.requestId!,
        cwd: "/tmp/trace-on",
      }),
    );
    await enabledReq;

    const sectionNames = beginSection.mock.calls.map((call) => call[0]);
    expect(sectionNames).toContain("paseo.ws.frame.outbound");
    expect(sectionNames).toContain("paseo.ws.frame.inbound");
    expect(sectionNames).toContain("paseo.ws.json.parse");
    expect(endSection).toHaveBeenCalledTimes(beginSection.mock.calls.length);
  });
});
