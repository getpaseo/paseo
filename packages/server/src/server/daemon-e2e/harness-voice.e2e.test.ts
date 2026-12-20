import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { OmpAgentClient } from "../agent/providers/omp/agent.js";
import { FakeOmp } from "../agent/providers/omp/test-utils/fake-omp.js";
import { createTestPaseoDaemon, DaemonClient } from "../test-utils/index.js";

test("two Paseo clients share an OMP agent but only the caller gets voice events", async () => {
  const runtime = new FakeOmp();
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: false,
    providerOverrides: { omp: { enabled: true } },
    agentClients: { omp: new OmpAgentClient({ logger: createTestLogger(), runtime }) },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const caller = new DaemonClient({ url });
  const other = new DaemonClient({ url });
  try {
    await Promise.all([caller.connect(), other.connect()]);
    const agent = await caller.createAgent({ config: { provider: "omp", cwd: daemon.workDir } });
    expect(agent.capabilities.supportsHarnessVoiceWebRTC).toBe(true);
    const liveConnect = vi.fn().mockResolvedValue("answer");
    const liveStop = vi.fn().mockResolvedValue(undefined);
    const session = Object.assign(runtime.latestSession(), { liveConnect, liveStop });
    const input = {
      agentId: agent.id,
      callId: "call",
      transport: { type: "webrtc", sdp: "offer" } as const,
    };
    const caption = vi.fn();
    const otherEvent = vi.fn();
    caller.on("voice.harness.event", caption);
    other.on("voice.harness.event", otherEvent);
    await expect(caller.startHarnessVoice(input)).resolves.toEqual({
      type: "webrtc",
      sdp: "answer",
    });
    await expect(other.startHarnessVoice(input)).rejects.toThrow(/already active/);
    expect(liveConnect).toHaveBeenCalledExactlyOnceWith("offer");
    await other.stopHarnessVoice({ agentId: agent.id, callId: input.callId });
    expect(liveStop).not.toHaveBeenCalled();
    session.emit({ type: "live_transcript", turn: 1, role: "user", text: "Hi", final: true });
    await expect
      .poll(() => caption.mock.calls, { timeout: 5_000 })
      .toEqual([
        [
          {
            type: "voice.harness.event",
            payload: {
              agentId: agent.id,
              callId: "call",
              event: {
                type: "transcript",
                role: "user",
                messageId: "user-1",
                text: "Hi",
                status: "final",
              },
            },
          },
        ],
      ]);
    await caller.close();
    await expect.poll(() => liveStop.mock.calls.length, { timeout: 5_000 }).toBe(1);
    expect(otherEvent).not.toHaveBeenCalled();
    await other.startHarnessVoice({ ...input, callId: "next" });
    await other.stopHarnessVoice({ agentId: agent.id, callId: "next" });
    expect(liveStop).toHaveBeenCalledTimes(2);
  } finally {
    await Promise.all([caller.close(), other.close()]);
    await daemon.close();
  }
});

test("a direct call resumes a sleeping session but cannot reopen an archived chat", async () => {
  const runtime = new FakeOmp();
  const liveConnect = vi.fn().mockResolvedValue("answer");
  runtime.setSessionSetup((session, launch) => {
    if (!launch.session) return;
    Object.assign(session, {
      liveConnect: () => liveConnect(session.state.sessionId),
      liveStop: vi.fn().mockResolvedValue(undefined),
    });
  });
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: false,
    providerOverrides: { omp: { enabled: true } },
    agentClients: { omp: new OmpAgentClient({ logger: createTestLogger(), runtime }) },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const agent = await client.createAgent({ config: { provider: "omp", cwd: daemon.workDir } });
    const input = {
      agentId: agent.id,
      callId: "resume",
      transport: { type: "webrtc", sdp: "offer" } as const,
    };
    await daemon.daemon.agentManager.closeAgent(agent.id);
    await client.startHarnessVoice(input);
    expect(liveConnect).toHaveBeenCalledExactlyOnceWith(agent.persistence?.sessionId);
    await client.stopHarnessVoice({ agentId: agent.id, callId: input.callId });

    await client.archiveAgent(agent.id);
    await expect(client.startHarnessVoice(input)).rejects.toThrow(/archived/i);
    expect(liveConnect).toHaveBeenCalledOnce();
    expect(runtime.recordedLaunches.filter((launch) => launch.session)).toHaveLength(1);
  } finally {
    await client.close();
    await daemon.close();
  }
});
