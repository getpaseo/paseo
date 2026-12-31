import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ProxiedChildProcess } from "./proxied-child-process.js";
import { ProxySession, type SpawnDispatchPayload } from "./proxy-session.js";

let fakeHelper: EventEmitter & {
  connected: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  channel: EventEmitter;
  send: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};
let initSent: Promise<void>;

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(() => fakeHelper),
}));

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
    onRetireRequested: vi.fn(),
    onClosed,
  });
  session.ready.catch(() => {});
  return { session, onClosed };
}

function createPendingFailure() {
  const errors: Error[] = [];
  const handle = {
    isActive: true,
    isRefed: false,
    phase: "spawning",
    failBeforeSpawn: vi.fn((error: Error) => errors.push(error)),
    handleHelperLost: vi.fn((error: Error) => errors.push(error)),
  };
  return { handle: handle as unknown as ProxiedChildProcess, errors };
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
  const pending = createPendingFailure();
  created.session.dispatch(SPAWN_PAYLOAD, pending.handle, vi.fn());
  for (const event of events) {
    if (event === "exit") {
      fakeHelper.exitCode = options.exitCode ?? null;
      fakeHelper.signalCode = options.exitCode === undefined ? "SIGKILL" : null;
      fakeHelper.emit("exit", fakeHelper.exitCode, fakeHelper.signalCode);
    } else if (event === "error") {
      fakeHelper.emit("error", new Error("IPC write failed"));
    } else {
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
    fakeHelper = Object.assign(new EventEmitter(), {
      connected: true,
      exitCode: null,
      signalCode: null,
      channel: new EventEmitter(),
      send: vi.fn((msg: { type: string }) => {
        if (msg.type === "init") resolveInit();
      }),
      kill: vi.fn(),
      disconnect: vi.fn(() => {
        fakeHelper.connected = false;
      }),
      ref: vi.fn(),
      unref: vi.fn(),
    });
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
      await vi.advanceTimersByTimeAsync(advanceMs);
    }
    expect(pending.errors).toHaveLength(1);
    expect(pending.errors[0]?.message).toBe(expected);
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

  test("disconnect just before readiness deadline preserves SIGKILL over ETIMEDOUT", async () => {
    const { session, onClosed } = createSession();
    await initSent;
    const pending = createPendingFailure();
    session.dispatch(SPAWN_PAYLOAD, pending.handle, vi.fn());
    let readySettled = false;
    void session.ready.then(
      () => (readySettled = true),
      () => (readySettled = true),
    );

    await vi.advanceTimersByTimeAsync(990);
    fakeHelper.emit("disconnect");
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

  test("close() during startup disconnect grace rejects ready without waiting for exit", async () => {
    const { session, onClosed } = createSession();
    await initSent;
    const pending = createPendingFailure();
    session.dispatch(SPAWN_PAYLOAD, pending.handle, vi.fn());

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
