import { EventEmitter } from "node:events";
import pino from "pino";
import { expect, test } from "vitest";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { SessionDelivery, type OwnedOperation } from "../owned-subscriptions/index.js";
import { VoiceSessions } from "./index.js";
import type { StreamingTranscriptionSession } from "../../speech/speech-provider.js";

class FakeStream extends EventEmitter implements StreamingTranscriptionSession {
  readonly requiredSampleRate = 16000;
  async connect() {}
  appendPcm16() {}
  commit() {}
  clear() {}
  close() {}
}

function createVoiceSessions(
  delivery: SessionDelivery,
  stt: StreamingTranscriptionSession,
  demandChanged: (hasDemand: boolean) => void = () => {},
): VoiceSessions {
  const voice = new VoiceSessions(
    {
      sessionId: "voice-test",
      logger: pino({ level: "silent" }),
      host: {
        emit() {},
        async loadAgent() {
          throw new Error("Unexpected agent load");
        },
        async reloadAgentSession() {
          throw new Error("Unexpected agent reload");
        },
        async rewriteClosedAgentConfig() {
          throw new Error("Unexpected agent config rewrite");
        },
        async sendSpokenInput() {
          throw new Error("Unexpected spoken input");
        },
        async interruptAgentIfRunning() {},
        hasActiveAgentRun: () => false,
      },
      stt: null,
      tts: null,
      dictation: { stt: { id: "local", createSession: () => stt } },
    },
    delivery,
    () => demandChanged(voice.hasDemand),
  );
  return voice;
}

test("a failed speech close reports the failure without retaining observation demand", async () => {
  class BrokenCloseStream extends FakeStream {
    override close() {
      throw new Error("Speech worker close failed");
    }
  }
  const source = {};
  const delivery = new SessionDelivery(() => {});
  delivery.attach(source, true);
  const demands: boolean[] = [];
  const voice = createVoiceSessions(delivery, new BrokenCloseStream(), (hasDemand) =>
    demands.push(hasDemand),
  );
  const request = {
    type: "dictation_stream_start" as const,
    dictationId: "recording",
    format: "audio/pcm;rate=16000;bits=16",
  };
  await delivery.request(source, request, () => voice.handleMessage(request));
  expect(voice.hasDemand).toBe(true);
  await expect(delivery.detach(source)).rejects.toThrow();
  expect(voice.hasDemand).toBe(false);
  expect(demands.at(-1)).toBe(false);
});

test("closing voice source replies with retryable dictation_stream_error instead of dropping dictation stream messages", async () => {
  const sent: Array<{ source: object; message: SessionOutboundMessage; permitted: boolean }> = [];
  let activeOwner: OwnedOperation | null = null;
  let capturedDuringStart = 0;
  let released = false;
  class CapturingDelivery extends SessionDelivery {
    override operation(
      accepts: (message: SessionOutboundMessage) => boolean,
      stop: () => void | Promise<void>,
    ): OwnedOperation {
      const owner = super.operation(accepts, stop);
      if (!activeOwner) {
        activeOwner = owner;
      }
      if (!released) {
        capturedDuringStart += 1;
      }
      return owner;
    }
  }

  const delivery = new CapturingDelivery((source, message) => {
    sent.push({ source, message, permitted: delivery.permits(source, message) });
  });
  const requester = {};
  const bystander = {};
  delivery.attach(requester, true);
  delivery.attach(bystander, true);

  const voice = createVoiceSessions(delivery, new FakeStream());

  const startMsg = {
    type: "dictation_stream_start" as const,
    dictationId: "d-start",
    format: "audio/pcm;rate=16000;bits=16",
  };
  const chunkMsg = {
    type: "dictation_stream_chunk" as const,
    dictationId: "d-chunk",
    seq: 0,
    audio: "",
    format: "audio/pcm;rate=16000;bits=16",
  };
  const finishMsg = {
    type: "dictation_stream_finish" as const,
    dictationId: "d-finish",
    finalSeq: 0,
  };
  const cancelMsg = {
    type: "dictation_stream_cancel" as const,
    dictationId: "d-cancel",
  };

  // Queue messages while the source is open, then begin closing its active voice owner
  // before the dispatched microtasks execute (while the socket itself remains attached).
  const pending = Promise.all([
    delivery.request(requester, startMsg, () => voice.handleMessage(startMsg)),
    delivery.request(requester, chunkMsg, () => voice.handleMessage(chunkMsg)),
    delivery.request(requester, finishMsg, () => voice.handleMessage(finishMsg)),
    delivery.request(requester, cancelMsg, () => voice.handleMessage(cancelMsg)),
  ]);
  expect(capturedDuringStart).toBe(1);
  expect(activeOwner).not.toBeNull();
  released = true;
  const releasing = activeOwner!.release();
  await Promise.all([pending, releasing]);

  const errors = sent.filter((entry) => entry.message.type === "dictation_stream_error");
  expect(errors.map((entry) => entry.message)).toEqual([
    {
      type: "dictation_stream_error",
      payload: {
        dictationId: "d-start",
        error: "Voice session is closing",
        retryable: true,
      },
    },
    {
      type: "dictation_stream_error",
      payload: {
        dictationId: "d-chunk",
        error: "Voice session is closing",
        retryable: true,
      },
    },
    {
      type: "dictation_stream_error",
      payload: {
        dictationId: "d-finish",
        error: "Voice session is closing",
        retryable: true,
      },
    },
  ]);
  for (const entry of errors) {
    expect(entry.source).toBe(requester);
    expect(entry.permitted).toBe(true);
  }
  expect(sent.filter((entry) => entry.source === bystander)).toEqual([]);
  expect(delivery.registrationCount).toBe(0);
});

test("detached socket during queued dictation_stream_start resolves without unhandled errors or leaked registrations", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  const voice = createVoiceSessions(delivery, new FakeStream());

  const start = {
    type: "dictation_stream_start" as const,
    dictationId: "d-detach",
    format: "audio/pcm;rate=16000;bits=16",
  };
  const startPromise = delivery.request(source, start, () => voice.handleMessage(start));
  await delivery.detach(source);
  await expect(startPromise).resolves.toBeUndefined();
  expect(voice.hasDemand).toBe(false);
  expect(delivery.registrationCount).toBe(0);
});
