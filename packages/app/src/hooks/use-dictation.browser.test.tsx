import {
  DictationStreamError,
  type ConnectionState,
  type StartDictationStreamOptions,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { act, cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { runMessageInputKeyboardAction } from "@/composer/input/state";
import type { DictationAudioSourceCallbacks, DictationAudioSourceController } from "@/dictation";
import {
  awaitsDictationDecision,
  useDictation,
  type UseDictationOptions,
  type UseDictationResult,
} from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";

afterEach(cleanup);

const NOOP = () => {};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createManualScheduler() {
  const timers = new Set<() => void>();
  return {
    schedule: (cb: () => void) => {
      timers.add(cb);
      return () => void timers.delete(cb);
    },
    flushNext() {
      const [first] = timers;
      if (!first) return;
      timers.delete(first);
      first();
    },
  };
}

function createFakeAudio() {
  let callbacks: DictationAudioSourceCallbacks | null = null;
  let active = false;
  let starts = 0;
  let stops = 0;

  return {
    createAudioSource: (cb: DictationAudioSourceCallbacks): DictationAudioSourceController => {
      callbacks = cb;
      return {
        start: async () => {
          starts += 1;
          active = true;
        },
        stop: async () => {
          stops += 1;
          active = false;
        },
        dispose: async () => {
          active = false;
        },
      };
    },
    isActive: () => active,
    starts: () => starts,
    stops: () => stops,
    emitChunk: (bytes: Uint8Array) => callbacks?.onPcmSegment(bytes),
  };
}

function createFakeDaemon(initialConnected = true) {
  let status: ConnectionState = { status: initialConnected ? "connected" : "disconnected" };
  const connListeners = new Set<(s: ConnectionState) => void>();
  const rawListeners = new Set<(m: SessionOutboundMessage) => void>();
  const starts: Array<{ id: string; format: string; options?: StartDictationStreamOptions }> = [];
  const chunks: Array<{ id: string; seq: number; audio: string }> = [];
  const finishes: Array<{ id: string; finalSeq: number }> = [];
  const cancels: string[] = [];

  const handlers = {
    start: async (_id: string) => undefined as void,
    chunk: async (_id: string, _seq: number) => undefined as void,
    finish: async (dictationId: string) => ({ dictationId, text: "transcribed speech" }),
  };

  const client = {
    get isConnected() {
      return status.status === "connected";
    },
    startDictationStream: (id: string, format: string, options?: StartDictationStreamOptions) => {
      starts.push({ id, format, options });
      return handlers.start(id);
    },
    sendDictationStreamChunk: (id: string, seq: number, audio: string) => {
      chunks.push({ id, seq, audio });
      return handlers.chunk(id, seq);
    },
    finishDictationStream: (id: string, finalSeq: number) => {
      finishes.push({ id, finalSeq });
      return handlers.finish(id);
    },
    cancelDictationStream: (id: string) => void cancels.push(id),
    subscribeConnectionStatus: (listener: (s: ConnectionState) => void) => {
      connListeners.add(listener);
      listener(status);
      return () => void connListeners.delete(listener);
    },
    subscribeRawMessages: (listener: (m: SessionOutboundMessage) => void) => {
      rawListeners.add(listener);
      return () => void rawListeners.delete(listener);
    },
    on: () => NOOP,
  } as unknown as DaemonClient;

  return {
    client,
    handlers,
    starts,
    chunks,
    finishes,
    cancels,
    chunksFor: (id: string) => chunks.filter((c) => c.id === id),
    setConnected(connected: boolean) {
      status = { status: connected ? "connected" : "disconnected" };
      connListeners.forEach((listener) => listener(status));
    },
  };
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function mountDictation(options: Omit<UseDictationOptions, "targetKey"> & { targetKey?: string }) {
  let latest!: UseDictationResult;
  function Harness(props: UseDictationOptions) {
    latest = useDictation(props);
    return <span data-testid="dictation-status">{latest.status.kind}</span>;
  }
  const view = render(
    <I18nextProvider i18n={i18n}>
      <Harness targetKey="srv:agent-1" {...options} />
    </I18nextProvider>,
  );
  return {
    view,
    get current() {
      return latest;
    },
  };
}

function recordCommitPhases(phases: string[]): React.ProfilerOnRenderCallback {
  return (_, phase) => {
    phases.push(phase);
  };
}

function DictationProbe({ targetKey }: { targetKey: string }) {
  const { status } = useDictation({ targetKey, client: null, onTranscript: NOOP });
  return <span data-testid="dictation-status">{status.kind}</span>;
}

describe("useDictation", () => {
  it("switches the target in one commit when already idle", () => {
    const phases: string[] = [];
    const onRender = recordCommitPhases(phases);
    const view = render(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="first" />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    phases.length = 0;

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="second" />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    expect(phases).toEqual(["update"]);
  });

  it("never kills the microphone or wipes audio when startDictationStream times out", async () => {
    const audio = createFakeAudio();
    const daemon = createFakeDaemon(true);
    const timer = createManualScheduler();
    const errors: Error[] = [];
    const startDeferred = createDeferred<void>();
    daemon.handlers.start = () => startDeferred.promise;

    const hook = mountDictation({
      client: daemon.client,
      onTranscript: NOOP,
      onError: (err) => errors.push(err),
      createAudioSource: audio.createAudioSource,
      scheduleTimer: timer.schedule,
      random: () => 0,
    });

    await act(async () => {
      await hook.current.startDictation();
      audio.emitChunk(new Uint8Array([1, 2, 3, 4]));
    });
    expect(audio.isActive()).toBe(true);
    expect(hook.current.hasBufferedAudio).toBe(true);

    await act(async () => {
      startDeferred.reject(
        new DictationStreamError("Timed out starting dictation stream (15000ms)", {
          retryable: true,
        }),
      );
      await flushMicrotasks();
    });

    expect(audio.isActive()).toBe(true);
    expect(audio.stops()).toBe(0);
    expect(hook.current.status).toEqual({ kind: "recording" });
    expect(hook.current.transportState).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "Timed out starting dictation stream (15000ms)",
    });
    expect(hook.current.hasBufferedAudio).toBe(true);
    expect(errors).toEqual([]);
  });

  it("preserves buffered audio when a hung start races Confirm and delivers the transcript", async () => {
    const audio = createFakeAudio();
    const daemon = createFakeDaemon(true);
    const transcripts: string[] = [];
    const hungStart = createDeferred<void>();
    let attempt = 0;
    daemon.handlers.start = () => (++attempt === 1 ? hungStart.promise : Promise.resolve());
    daemon.handlers.finish = async (dictationId) => ({
      dictationId,
      text: "preserved across start timeout",
    });

    const hook = mountDictation({
      client: daemon.client,
      onTranscript: (text) => transcripts.push(text),
      createAudioSource: audio.createAudioSource,
      scheduleTimer: createManualScheduler().schedule,
      random: () => 0,
    });

    await act(async () => {
      await hook.current.startDictation();
      audio.emitChunk(new Uint8Array([10, 20, 30, 40]));
    });

    await act(async () => {
      await hook.current.confirmDictation();
      hungStart.reject(new DictationStreamError("Timed out starting", { retryable: true }));
      await flushMicrotasks();
    });

    expect(daemon.starts).toHaveLength(2);
    expect(daemon.cancels).toEqual([daemon.starts[0].id]);
    expect(daemon.chunksFor(daemon.starts[1].id)).toHaveLength(1);
    expect(transcripts).toEqual(["preserved across start timeout"]);
    expect(hook.current.status).toEqual({ kind: "idle" });
  });

  it("retries mid-stream chunk send errors without stopping capture or losing audio", async () => {
    const audio = createFakeAudio();
    const daemon = createFakeDaemon(true);
    const timer = createManualScheduler();
    const transcripts: string[] = [];
    let failOnce = true;
    daemon.handlers.chunk = (_id, seq) => {
      if (seq === 1 && failOnce) {
        failOnce = false;
        return Promise.reject(new Error("WebSocket write failed"));
      }
      return Promise.resolve();
    };

    const hook = mountDictation({
      client: daemon.client,
      onTranscript: (text) => transcripts.push(text),
      createAudioSource: audio.createAudioSource,
      scheduleTimer: timer.schedule,
      random: () => 0,
    });

    await act(async () => {
      await hook.current.startDictation();
      await flushMicrotasks();
      audio.emitChunk(new Uint8Array([1, 2]));
      await flushMicrotasks();
      audio.emitChunk(new Uint8Array([3, 4]));
      await flushMicrotasks();
    });

    expect(audio.isActive()).toBe(true);
    expect(hook.current.transportState).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "WebSocket write failed",
    });

    await act(async () => {
      audio.emitChunk(new Uint8Array([5, 6]));
      timer.flushNext();
      await flushMicrotasks();
    });

    expect(daemon.starts).toHaveLength(2);
    expect(daemon.chunksFor(daemon.starts[1].id).map((chunk) => chunk.seq)).toEqual([0, 1, 2]);
    await act(async () => {
      await hook.current.confirmDictation();
      await flushMicrotasks();
    });
    expect(transcripts).toEqual(["transcribed speech"]);
  });

  it("supports offline Start and offline Confirm, then auto-transcribes on reconnect", async () => {
    const audio = createFakeAudio();
    const daemon = createFakeDaemon(false);
    const transcripts: string[] = [];
    daemon.handlers.finish = async (dictationId) => ({
      dictationId,
      text: "recorded while offline",
    });

    const hook = mountDictation({
      client: daemon.client,
      onTranscript: (text) => transcripts.push(text),
      createAudioSource: audio.createAudioSource,
      scheduleTimer: createManualScheduler().schedule,
      random: () => 0,
    });

    await act(async () => {
      await hook.current.startDictation();
      audio.emitChunk(new Uint8Array([7, 8, 9, 10]));
      audio.emitChunk(new Uint8Array([11, 12, 13, 14]));
    });
    expect(hook.current.transportState).toEqual({ kind: "waiting_for_connection" });
    expect(daemon.starts).toHaveLength(0);

    await act(async () => {
      await hook.current.confirmDictation();
      await flushMicrotasks();
    });
    expect(hook.current.recordingPhase).toBe("stopped");
    expect(hook.current.isProcessing).toBe(true);
    expect(hook.current.transportState).toEqual({ kind: "waiting_for_connection" });

    await act(async () => {
      daemon.setConnected(true);
      await flushMicrotasks(12);
    });
    expect(daemon.finishes).toEqual([{ id: daemon.starts[0].id, finalSeq: 1 }]);
    expect(transcripts).toEqual(["recorded while offline"]);
    expect(hook.current.status).toEqual({ kind: "idle" });
  });

  it("retries buffered audio instead of wiping when dictation-toggle runs on failed or empty states", async () => {
    const audio = createFakeAudio();
    const daemon = createFakeDaemon(true);
    const transcripts: string[] = [];
    let finishMode: "fail" | "empty" | "succeed" = "fail";
    daemon.handlers.finish = async (dictationId) => {
      if (finishMode === "fail") {
        throw new DictationStreamError("Model unavailable", { retryable: false });
      }
      return { dictationId, text: finishMode === "empty" ? "   " : "recovered via shortcut" };
    };

    const hook = mountDictation({
      client: daemon.client,
      onTranscript: (text) => transcripts.push(text),
      createAudioSource: audio.createAudioSource,
      scheduleTimer: createManualScheduler().schedule,
      random: () => 0,
    });

    const pressToggle = () =>
      runMessageInputKeyboardAction("dictation-toggle", {
        dictationDecision: awaitsDictationDecision(hook.current.status)
          ? {
              retry: hook.current.retryFailedDictation,
              discard: hook.current.discardFailedDictation,
            }
          : null,
        focusInput: NOOP,
        isDictationRecording: hook.current.isRecordingActive,
        markTranscriptForSend: NOOP,
        confirmDictation: hook.current.confirmDictation,
        cancelDictation: hook.current.cancelDictation,
        startDictation: hook.current.startDictation,
        toggleRealtimeVoice: NOOP,
        isRealtimeVoiceActive: false,
        toggleRealtimeVoiceMute: NOOP,
      });

    await act(async () => {
      await hook.current.startDictation();
      await flushMicrotasks();
      audio.emitChunk(new Uint8Array([21, 22, 23, 24]));
      await hook.current.confirmDictation();
      await flushMicrotasks();
    });

    expect(hook.current.status).toEqual({ kind: "failed" });
    await act(async () => await hook.current.startDictation());
    expect(audio.starts()).toBe(1);

    finishMode = "empty";
    await act(async () => {
      pressToggle();
      await flushMicrotasks(10);
    });
    expect(audio.starts()).toBe(1);
    expect(hook.current.status).toEqual({ kind: "empty", reason: "no-transcript" });

    finishMode = "succeed";
    await act(async () => {
      pressToggle();
      await flushMicrotasks(10);
    });
    expect(audio.starts()).toBe(1);
    expect(transcripts).toEqual(["recovered via shortcut"]);
    expect(hook.current.status).toEqual({ kind: "idle" });
  });
});
