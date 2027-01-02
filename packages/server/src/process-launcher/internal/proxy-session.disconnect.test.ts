import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ProxiedChildProcess } from "./proxied-child-process.js";
import { ProxySession, type SpawnDispatchPayload } from "./proxy-session.js";

class FakeHelperProcess extends EventEmitter {
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly channel = Object.assign(new EventEmitter(), {
    ref: vi.fn(),
    unref: vi.fn(),
  });
  readonly send: ReturnType<typeof vi.fn>;
  readonly kill = vi.fn();
  readonly disconnect = vi.fn(() => {
    this.connected = false;
  });
  readonly ref = vi.fn();
  readonly unref = vi.fn();

  constructor(onInit: () => void) {
    super();
    this.send = vi.fn((msg: { type: string }) => {
      if (msg.type === "init") {
        onInit();
      }
    });
  }
}

let fakeHelper: FakeHelperProcess;
let initSent: Promise<void>;

const SPAWN_PAYLOAD: SpawnDispatchPayload = {
  command: "sleep",
  args: ["60"],
  cwd: "/tmp",
  env: {},
  stdio: ["ignore", "pipe", "pipe"],
  detached: false,
  shell: false,
};

function createSession() {
  const onClosed = vi.fn();
  const session = new ProxySession({
    responseTimeoutMs: 1_000,
    spawnHelper: () => fakeHelper as unknown as ChildProcess,
    onRetireRequested: vi.fn(),
    onClosed,
  });
  session.ready.catch(() => {});
  return { session, onClosed };
}

function createPendingChild() {
  const errors: Error[] = [];
  const closes: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
  const handle = new ProxiedChildProcess({
    command: SPAWN_PAYLOAD.command,
    args: SPAWN_PAYLOAD.args,
    stdio: SPAWN_PAYLOAD.stdio,
    detached: false,
    killSignal: "SIGTERM",
    onRefChange: () => {},
    onSettled: () => {},
  });
  handle.on("error", (error: Error) => errors.push(error));
  handle.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    closes.push({ code, signal });
  });
  return { handle, errors, closes };
}

type HelperEvent = "disconnect" | "error" | "exit";

async function runOrder(
  events: readonly HelperEvent[],
  options: { readonly startup?: boolean; readonly exitCode?: number | null } = {},
) {
  const created = createSession();
  await initSent;
  if (!options.startup) {
    fakeHelper.emit("message", { type: "ready", pid: 4242 });
    await created.session.ready;
  }
  const pending = createPendingChild();
  created.session.dispatch(SPAWN_PAYLOAD, pending.handle, vi.fn());
  for (const event of events) {
    if (event === "exit") {
      fakeHelper.exitCode = options.exitCode ?? null;
      fakeHelper.signalCode = options.exitCode === undefined ? "SIGKILL" : null;
      fakeHelper.emit("exit", fakeHelper.exitCode, fakeHelper.signalCode);
    } else if (event === "error") {
      fakeHelper.emit("error", new Error("IPC write failed"));
    } else {
      fakeHelper.connected = false;
      fakeHelper.emit("disconnect");
    }
  }
  return { ...created, pending };
}

describe("ProxySession helper disconnect/exit ordering", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    let resolveInit!: () => void;
    initSent = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });
    fakeHelper = new FakeHelperProcess(resolveInit);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    {
      name: "disconnect -> exit retains signal",
      events: ["disconnect", "exit"] as const,
      expected: "Process launcher helper IPC disconnected unexpectedly (code=null, signal=SIGKILL)",
    },
    {
      name: "disconnect -> error -> exit retains signal",
      events: ["disconnect", "error", "exit"] as const,
      expected: "Process launcher helper IPC disconnected unexpectedly (code=null, signal=SIGKILL)",
    },
    {
      name: "disconnect -> error -> no exit preserves IPC error context",
      events: ["disconnect", "error"] as const,
      advanceMs: 100,
      expected:
        "Process launcher helper IPC disconnected unexpectedly (code=null, signal=null); IPC error: IPC write failed",
    },
    {
      name: "exit -> disconnect retains exit wording",
      events: ["exit", "disconnect"] as const,
      options: { exitCode: 42 },
      expected: "Process launcher helper exited unexpectedly (code=42, signal=null)",
    },
  ])("$name", async ({ events, expected, advanceMs, options }) => {
    const { session, onClosed, pending } = await runOrder(events, options);
    if (advanceMs) {
      expect(pending.errors).toEqual([]);
      expect(session.isAcceptingSpawns).toBe(false);
      expect(session.helperPid).toBeNull();
      await vi.advanceTimersByTimeAsync(advanceMs);
      // Flush the setImmediate I/O-poll deferral queued by the grace timeout.
      await vi.advanceTimersToNextTimerAsync();
    }
    expect(pending.errors).toHaveLength(1);
    expect(pending.errors[0]?.message).toBe(expected);
    expect(pending.closes).toHaveLength(1);
    expect(onClosed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(pending.errors).toHaveLength(1);
    if (advanceMs) {
      expect(fakeHelper.kill).toHaveBeenCalledWith("SIGKILL");
    }
    await session.close();
  });

  test("startup disconnect -> error -> exit retains signal for queued dispatch", async () => {
    const { session, pending } = await runOrder(["disconnect", "error", "exit"], {
      startup: true,
    });
    await expect(session.ready).rejects.toThrow("signal=SIGKILL");
    expect(pending.errors).toHaveLength(1);
    expect(pending.errors[0]?.message).toContain("signal=SIGKILL");
    await session.close();
  });

  test("startup exit -> disconnect settles once with exit wording and does not arm grace timer", async () => {
    const { session, onClosed, pending } = await runOrder(["exit", "disconnect"], {
      startup: true,
      exitCode: 17,
    });
    await expect(session.ready).rejects.toThrow(
      "Process launcher helper exited unexpectedly (code=17, signal=null)",
    );
    expect(pending.errors).toHaveLength(1);
    expect(pending.errors[0]?.message).toBe(
      "Process launcher helper exited unexpectedly (code=17, signal=null)",
    );
    expect(onClosed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(pending.errors).toHaveLength(1);
    await session.close();
  });

  test("disconnect just before readiness deadline preserves SIGKILL over ETIMEDOUT", async () => {
    const { session, onClosed } = createSession();
    await initSent;
    const pending = createPendingChild();
    session.dispatch(SPAWN_PAYLOAD, pending.handle, vi.fn());
    let readySettled = false;
    void session.ready
      .finally(() => {
        readySettled = true;
      })
      .catch(() => {});

    await vi.advanceTimersByTimeAsync(990);
    fakeHelper.connected = false;
    fakeHelper.emit("disconnect");
    expect(session.isAcceptingSpawns).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(readySettled).toBe(false);
    expect(pending.errors).toEqual([]);

    fakeHelper.signalCode = "SIGKILL";
    fakeHelper.emit("exit", null, "SIGKILL");

    await expect(session.ready).rejects.toThrow("signal=SIGKILL");
    expect(pending.errors).toHaveLength(1);
    expect(pending.errors[0]?.message).toBe(
      "Process launcher helper IPC disconnected unexpectedly (code=null, signal=SIGKILL)",
    );
    expect(onClosed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(pending.errors).toHaveLength(1);
    await session.close();
  });

  test("disconnect just before spawn response deadline preserves SIGKILL over ETIMEDOUT", async () => {
    const { session, onClosed } = createSession();
    await initSent;
    fakeHelper.emit("message", { type: "ready", pid: 4242 });
    await session.ready;

    const pending = createPendingChild();
    session.dispatch(SPAWN_PAYLOAD, pending.handle, vi.fn());

    await vi.advanceTimersByTimeAsync(990);
    fakeHelper.connected = false;
    fakeHelper.emit("disconnect");
    await vi.advanceTimersByTimeAsync(50);
    expect(pending.errors).toEqual([]);

    fakeHelper.signalCode = "SIGKILL";
    fakeHelper.emit("exit", null, "SIGKILL");

    expect(pending.errors).toHaveLength(1);
    expect(pending.errors[0]?.message).toBe(
      "Process launcher helper IPC disconnected unexpectedly (code=null, signal=SIGKILL)",
    );
    expect(onClosed).toHaveBeenCalledTimes(1);
    await session.close();
  });

  test("exit arriving before grace setImmediate deferral still retains SIGKILL", async () => {
    const { session, onClosed, pending } = await runOrder(["disconnect", "error"]);
    await vi.advanceTimersByTimeAsync(100);
    // Timer elapsed and queued the setImmediate I/O-poll deferral; exit arriving
    // in that poll turn must still win over the fallback.
    expect(pending.errors).toEqual([]);

    fakeHelper.signalCode = "SIGKILL";
    fakeHelper.emit("exit", null, "SIGKILL");

    expect(pending.errors).toHaveLength(1);
    expect(pending.errors[0]?.message).toBe(
      "Process launcher helper IPC disconnected unexpectedly (code=null, signal=SIGKILL)",
    );
    expect(onClosed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersToNextTimerAsync();
    expect(pending.errors).toHaveLength(1);
    await session.close();
  });

  test("close() during startup disconnect grace rejects ready without waiting for exit", async () => {
    const { session, onClosed } = createSession();
    await initSent;
    const pending = createPendingChild();
    session.dispatch(SPAWN_PAYLOAD, pending.handle, vi.fn());

    fakeHelper.connected = false;
    fakeHelper.emit("disconnect");
    const closePromise = session.close();

    await expect(session.ready).rejects.toThrow(
      "Process launcher was closed before command completed",
    );
    expect(pending.errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_600);
    await expect(closePromise).resolves.toBeUndefined();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(pending.errors).toHaveLength(1);
  });
});
