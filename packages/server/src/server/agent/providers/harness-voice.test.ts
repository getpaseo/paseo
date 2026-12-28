import { expect, onTestFinished, test, vi } from "vitest";
import { isolatePaseoHome } from "../../../test-utils/isolated-paseo-home.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createFakeCodexAppServer } from "./codex/test-utils/fake-app-server.js";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import { OmpAgentClient } from "./omp/agent.js";
import { FakeOmp } from "./omp/test-utils/fake-omp.js";
import { HarnessVoice } from "./harness-voice.js";

isolatePaseoHome();

const transport = { type: "webrtc", sdp: "offer" } as const;

test.each(["early", "late"])(
  "Codex voice accepts an %s SDP notification on the current thread",
  async (order) => {
    const appServer = createFakeCodexAppServer({
      "thread/realtime/start": () => {
        if (order === "early") answer();
        return {};
      },
      "thread/realtime/stop": () => ({}),
    });
    function notify(name: string, params: Record<string, unknown>) {
      appServer.child.stdout.write(
        JSON.stringify({
          method: "thread/realtime/" + name,
          params: { threadId: "thread-1", ...params },
        }) + "\n",
      );
    }
    function answer() {
      notify("sdp", { threadId: "unrelated", sdp: "wrong" });
      notify("sdp", { sdp: "answer" });
    }
    const session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: process.cwd(), modeId: "auto", model: "gpt-5.4" },
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    onTestFinished(() => session.close());
    expect(session.capabilities.supportsHarnessVoiceWebRTC).toBe(true);
    const emit = vi.fn();
    const call = session.startHarnessVoice({ transport, emit });
    await expect(session.canStopRuntime()).resolves.toBe(false);
    const start = await appServer.waitForRequest("thread/realtime/start");
    expect(start).toMatchObject({
      threadId: "thread-1",
      outputModality: "audio",
      clientManagedHandoffs: false,
      transport,
    });
    if (order === "late") {
      await new Promise<void>((resolve) => setImmediate(resolve));
      answer();
    }
    await expect(call.answer).resolves.toEqual({ type: "webrtc", sdp: "answer" });
    notify("transcript/delta", { role: "user", delta: "Show" });
    notify("transcript/delta", { role: "user", delta: " changes" });
    notify("transcript/done", { role: "user", text: "Show changes." });
    await expect
      .poll(() => emit.mock.calls, { timeout: 5_000 })
      .toEqual([
        [{ type: "transcript", role: "user", messageId: "1", text: "Show", status: "interim" }],
        [
          {
            type: "transcript",
            role: "user",
            messageId: "1",
            text: "Show changes",
            status: "interim",
          },
        ],
        [
          {
            type: "transcript",
            role: "user",
            messageId: "1",
            text: "Show changes.",
            status: "final",
          },
        ],
      ]);
    await Promise.all([call.stop(), call.stop()]);
    expect(
      appServer.requests().filter((request) => request.method === "thread/realtime/stop"),
    ).toMatchObject([{ params: { threadId: "thread-1" } }]);
    expect(
      appServer.requests().filter((request) => request.method === "thread/start"),
    ).toHaveLength(1);
    expect(appServer.requests().some((request) => request.method === "turn/start")).toBe(false);
    appServer.assertNoErrors();
  },
);

test("hanging up Codex voice preserves an in-flight text turn on the same thread", async () => {
  const appServer = createFakeCodexAppServer({
    "thread/loaded/list": () => ({ data: ["thread-1"] }),
    "thread/realtime/start": () => ({}),
    "thread/realtime/stop": () => ({}),
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: process.cwd(), model: "gpt-5.4" },
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  onTestFinished(() => session.close());
  await session.startTurn("work");
  appServer.startsTurn({ threadId: "thread-1", turnId: "fake-turn-1" });
  const emit = vi.fn();
  const call = session.startHarnessVoice({ transport, emit });
  const start = await appServer.waitForRequest("thread/realtime/start");
  expect(start.threadId).toBe("thread-1");
  appServer.child.stdout.write(
    JSON.stringify({
      method: "thread/realtime/sdp",
      params: { threadId: "thread-1", sdp: "answer" },
    }) + "\n",
  );
  await call.answer;
  await call.stop();
  appServer.completeTurn();
  const methods = appServer.requests().map((request) => request.method);
  expect(methods.filter((method) => method === "thread/start")).toHaveLength(1);
  expect(methods).not.toContain("turn/interrupt");
  expect(methods).not.toContain("thread/resume");
  appServer.assertNoErrors();
});

test("a protocol error closes the call and releases a still-open provider connection", async () => {
  const voice = new HarnessVoice();
  const stop = vi.fn().mockResolvedValue(undefined);
  const emit = vi.fn();
  const call = voice.start({ transport, emit }, async (negotiation) => {
    negotiation.bind(stop);
    negotiation.accept(transport);
  });
  await call.answer;
  voice.fail("disconnected");
  voice.end();
  await call.stop();
  expect(stop).toHaveBeenCalledOnce();
  expect(emit).toHaveBeenCalledExactlyOnceWith({ type: "closed", error: "disconnected" });
});

test("OMP voice uses the existing runtime, delivers live captions, and releases on live_end", async () => {
  const runtime = new FakeOmp();
  const client = new OmpAgentClient({ logger: createTestLogger(), runtime });
  const session = await client.createSession({ provider: "omp", cwd: process.cwd() });
  onTestFinished(() => session.close());
  const liveConnect = vi.fn().mockResolvedValue("answer");
  const liveStop = vi.fn().mockResolvedValue(undefined);
  const processSession = Object.assign(runtime.latestSession(), { liveConnect, liveStop });
  const emit = vi.fn();
  const call = session.startHarnessVoice!({ transport, emit });
  await expect(call.answer).resolves.toEqual({ type: "webrtc", sdp: "answer" });
  expect(liveConnect).toHaveBeenCalledWith("offer");
  expect(runtime.recordedLaunches).toHaveLength(1);
  expect(processSession.prompts).toEqual([]);
  await expect(session.canStopRuntime!()).resolves.toBe(false);
  processSession.emit({ type: "live_phase", phase: "speaking" });
  processSession.emit({
    type: "live_transcript",
    turn: 3,
    role: "assistant",
    text: "Hello",
    final: true,
  });
  processSession.emit({ type: "live_end", error: "network lost" });
  expect(emit.mock.calls).toEqual([
    [{ type: "state", state: "agent_speaking" }],
    [
      {
        type: "transcript",
        role: "assistant",
        messageId: "assistant-3",
        text: "Hello",
        status: "final",
      },
    ],
    [{ type: "closed", error: "network lost" }],
  ]);
  const next = session.startHarnessVoice!({ transport, emit });
  await next.answer;
  await call.stop();
  expect(liveStop).not.toHaveBeenCalled();
  await next.stop();
  expect(liveStop).toHaveBeenCalledOnce();
});

test("a cancelled negotiation cannot submit a late offer or stop its replacement", async () => {
  const voice = new HarnessVoice();
  const submit = vi.fn();
  const { promise, resolve } = Promise.withResolvers<void>();
  const input = { transport, emit: vi.fn() };
  const call = voice.start(input, async (negotiation) => {
    await promise;
    negotiation.bind(async () => {});
    submit();
  });
  expect(() => voice.start(input, async () => {})).toThrow(/already active/);
  const rejected = expect(call.answer).rejects.toThrow(/stopped/);
  await call.stop();
  await rejected;
  const next = voice.start(input, async (negotiation) => negotiation.accept(transport));
  resolve();
  await next.answer;
  expect(submit).not.toHaveBeenCalled();
  expect(voice.active).toBe(true);
  await next.stop();
});

test("missing answers time out and tear down the sideband", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const stop = vi.fn().mockResolvedValue(undefined);
  const voice = new HarnessVoice();
  const call = voice.start({ transport, emit: vi.fn() }, async (negotiation) =>
    negotiation.bind(stop),
  );
  const failed = expect(call.answer).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;
  expect(stop).toHaveBeenCalledOnce();
  expect(voice.active).toBe(false);
});
