import { expect, test, vi } from "vitest";
import type { HarnessVoiceInput } from "../../agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../messages.js";
import { SessionDelivery } from "../owned-subscriptions/index.js";
import { HarnessVoiceSessions } from "./harness-voice-sessions.js";

const agentId = "00000000-0000-4000-8000-000000000123";
const start = {
  type: "voice.harness.start.request",
  agentId,
  callId: "call",
  requestId: "start",
  transport: { type: "webrtc", sdp: "offer" },
} as const;
const stop = {
  type: "voice.harness.stop.request",
  agentId,
  callId: "call",
  requestId: "stop",
} as const;

function fixture() {
  const a = {};
  const b = {};
  const frames = new Map<object, SessionOutboundMessage[]>([
    [a, []],
    [b, []],
  ]);
  const delivery = new SessionDelivery((source, message) => {
    frames.get(source)!.push(message);
  });
  delivery.attach(a, true);
  delivery.attach(b, true);
  const release = vi.fn();
  const stopRemote = vi.fn().mockResolvedValue(undefined);
  const answer = Promise.withResolvers<{ type: "webrtc"; sdp: string }>();
  const connect = vi.fn(async (_id: string, _input: HarnessVoiceInput, _signal: AbortSignal) => ({
    answer: answer.promise,
    stop: stopRemote,
  }));
  const sessions = new HarnessVoiceSessions(delivery, {
    start: connect,
    reserve: () => release,
    reply: (message) => {
      expect(delivery.reply(message)).toBe(true);
    },
  });
  function send(socket: object, message: Parameters<HarnessVoiceSessions["handleMessage"]>[0]) {
    return delivery.request(socket, message, () => sessions.handleMessage(message));
  }
  return { a, b, delivery, frames, release, connect, stopRemote, answer, send };
}

test("only the initiating connection gets SDP and captions and can stop the call", async () => {
  const { a, b, delivery, frames, release, connect, stopRemote, answer, send } = fixture();
  answer.resolve({ type: "webrtc", sdp: "answer" });
  await send(a, start);
  const [id, input] = connect.mock.calls[0]!;
  expect(id).toBe(agentId);
  expect(input.transport).toEqual(start.transport);
  const event = {
    type: "transcript",
    role: "assistant",
    messageId: "one",
    text: "private",
    status: "final",
  } as const;
  input.emit(event);
  expect(frames.get(a)).toEqual([
    {
      type: "voice.harness.start.response",
      payload: { requestId: "start", transport: { type: "webrtc", sdp: "answer" } },
    },
    { type: "voice.harness.event", payload: { agentId, callId: "call", event } },
  ]);
  expect(frames.get(b)).toEqual([]);
  await send(b, stop);
  await send(a, { ...stop, callId: "previous" });
  expect(stopRemote).not.toHaveBeenCalled();
  await send(a, stop);
  await send(a, stop);
  expect(stopRemote).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(delivery.registrationCount).toBe(0);
  await delivery.close();
});

test("disconnect during negotiation cancels the provider and drops late frames", async () => {
  const { a, delivery, frames, release, connect, stopRemote, answer, send } = fixture();
  const pending = send(a, start);
  const [, input, signal] = connect.mock.calls[0]!;
  await delivery.detach(a);
  expect(signal.aborted).toBe(true);
  expect(stopRemote).toHaveBeenCalledOnce();
  answer.resolve({ type: "webrtc", sdp: "too late" });
  await expect(pending).rejects.toThrow();
  input.emit({ type: "state", state: "agent_speaking" });
  expect(frames.get(a)).toEqual([]);
  expect(release).toHaveBeenCalledOnce();
  await delivery.close();
});

test("a failed provider start releases the reservation", async () => {
  const { a, delivery, connect, release, send } = fixture();
  connect.mockRejectedValueOnce(new Error("unsupported"));
  await expect(send(a, start)).rejects.toThrow("unsupported");
  expect(release).toHaveBeenCalledOnce();
  expect(delivery.registrationCount).toBe(0);
  await delivery.close();
});
