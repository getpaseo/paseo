import { DictationStreamError } from "@getpaseo/client";
import { act, cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { OutputMute } from "@/audio/output-mute";
import type { DictationAudioSourceConfig, DictationAudioSourceController } from "@/dictation";
import {
  useDictation,
  type DictationProblem,
  type UseDictationResult,
} from "@/hooks/use-dictation";
import {
  type DictationAudioSource,
  useDictationAudioSource,
} from "@/hooks/use-dictation-audio-source";
import type { DictationClient } from "@/hooks/use-dictation.shared";
import { i18n } from "@/i18n/i18next";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import type { LocalFilePayload } from "@/utils/save-local-file";
import { createDeferred } from "@/test-utils/deferred";
import { createFakeDictationAudioSource } from "@/test-utils/fake-dictation-audio-source";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import { installSyntheticMicrophone } from "@/test-utils/synthetic-microphone";

const latestHandle: { current: UseDictationResult | null } = { current: null };
const latestAudioSource: { current: DictationAudioSource | null; segments: Uint8Array[] } = {
  current: null,
  segments: [],
};

afterEach(() => {
  latestHandle.current = null;
  latestAudioSource.current = null;
  latestAudioSource.segments = [];
  cleanup();
});

const NOOP = () => {};

function createTranscriptCollector() {
  const all: string[] = [];
  const waiters: Array<(text: string) => void> = [];
  const onTranscript = (text: string) => {
    all.push(text);
    waiters.shift()?.(text);
  };
  const next = () =>
    all.length > 0
      ? Promise.resolve(all[all.length - 1])
      : new Promise<string>((resolve) => {
          waiters.push(resolve);
        });
  return { all, onTranscript, next };
}

function createProblemCollector() {
  const all: DictationProblem[] = [];
  return { all, onProblem: (problem: DictationProblem) => void all.push(problem) };
}

function recordCommitPhases(phases: string[]): React.ProfilerOnRenderCallback {
  return (_, phase) => {
    phases.push(phase);
  };
}

function createFakeOutputMute(): OutputMute & { calls: Array<"mute" | "restore"> } {
  const calls: Array<"mute" | "restore"> = [];
  return {
    isSupported: true,
    calls,
    async mute() {
      calls.push("mute");
    },
    async restore() {
      calls.push("restore");
    },
  };
}

function createSavedFileCollector() {
  const saved: LocalFilePayload[] = [];
  return {
    saved,
    saveLocalFile: async (file: LocalFilePayload) => {
      saved.push(file);
    },
  };
}

function DictationProbe({
  targetKey,
  client = null,
  muteAudioWhileDictating = true,
  outputMute,
  onTranscript = NOOP,
  onProblem,
  createAudioSource,
  saveLocalFile,
}: {
  targetKey: string;
  client?: DictationClient | null;
  muteAudioWhileDictating?: boolean;
  outputMute?: OutputMute;
  onTranscript?: (text: string, meta: { requestId: string }) => void;
  onProblem?: (problem: DictationProblem) => void;
  createAudioSource?: (config: DictationAudioSourceConfig) => DictationAudioSourceController;
  saveLocalFile?: (file: LocalFilePayload) => Promise<void>;
}) {
  const handle = useDictation({
    targetKey,
    client,
    onTranscript,
    onProblem,
    muteAudioWhileDictating,
    outputMute,
    createAudioSource,
    saveLocalFile,
  });
  latestHandle.current = handle;
  return <span data-testid="dictation-status">{handle.status.kind}</span>;
}

describe("useDictation", () => {
  it("switches the target in one commit when already idle", () => {
    const phases: string[] = [];
    const onRender = recordCommitPhases(phases);
    const view = render(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="first" muteAudioWhileDictating={false} />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    phases.length = 0;

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="second" muteAudioWhileDictating={false} />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    expect(phases).toEqual(["update"]);
  });

  it("mutes on start and restores on cancel, unexpected track end, and target change", async () => {
    const mic = installSyntheticMicrophone();
    const outputMute = createFakeOutputMute();

    const view = render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe targetKey="first" outputMute={outputMute} />
      </I18nextProvider>,
    );

    // 1. Cancel restores mute.
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(outputMute.calls).toEqual(["mute"]);
    await act(async () => {
      await latestHandle.current!.cancelDictation();
    });
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    // 2. Unexpected microphone track end (e.g. USB unplug) restores mute automatically.
    outputMute.calls.length = 0;
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(outputMute.calls).toEqual(["mute"]);
    await act(async () => {
      mic.endLatestTrack();
    });
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    // 3. Target switch while recording restores mute.
    outputMute.calls.length = 0;
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(outputMute.calls).toEqual(["mute"]);
    await act(async () => {
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <DictationProbe targetKey="second" outputMute={outputMute} />
        </I18nextProvider>,
      );
    });
    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("cancels the active stream without opening a new stream when track ends with buffered PCM", async () => {
    const mic = installSyntheticMicrophone();
    const outputMute = createFakeOutputMute();
    const daemon = createFakeDictationDaemon();

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe targetKey="first" client={daemon.client} outputMute={outputMute} />
      </I18nextProvider>,
    );

    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(daemon.started).toHaveLength(1);
    expect(outputMute.calls).toEqual(["mute"]);

    // Buffer a partial (< 1s) PCM frame so stop() has pending audio in memory.
    await act(async () => {
      mic.deliverPcmFrame();
    });
    expect(latestHandle.current!.volume).toBeGreaterThan(0);

    const closeA = mic.holdNextClose();
    await act(async () => {
      mic.endLatestTrack();
      await closeA.started;
      closeA.release();
      await closeA.settled;
    });

    expect(outputMute.calls).toEqual(["mute", "restore"]);
    expect(daemon.cancelled).toEqual([daemon.started[0]]);
    expect(daemon.started).toHaveLength(1);
    expect(daemon.chunks).toEqual([]);
  });

  it("does not flush buffered PCM when abandoned during an in-flight confirm", async () => {
    const mic = installSyntheticMicrophone();
    const outputMute = createFakeOutputMute();
    const daemon = createFakeDictationDaemon();

    const view = render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe targetKey="first" client={daemon.client} outputMute={outputMute} />
      </I18nextProvider>,
    );

    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    await act(async () => {
      mic.deliverPcmFrame();
    });

    const closeA = mic.holdNextClose();
    let confirmPromise!: Promise<void>;
    act(() => {
      confirmPromise = latestHandle.current!.confirmDictation();
    });
    await closeA.started;

    // Abandon while confirm's non-discard stop() is still awaiting AudioContext.close().
    act(() => {
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <DictationProbe targetKey="second" client={daemon.client} outputMute={outputMute} />
        </I18nextProvider>,
      );
    });
    expect(outputMute.calls).toEqual(["mute", "restore"]);
    expect(daemon.cancelled).toEqual([daemon.started[0]]);

    await act(async () => {
      closeA.release();
      await closeA.settled;
      await confirmPromise;
    });

    expect(daemon.chunks).toEqual([]);
    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("does not flush abandoned recording PCM into a fast-started next recording or release its mute claim", async () => {
    const mic = installSyntheticMicrophone();
    const outputMute = createFakeOutputMute();
    const daemon = createFakeDictationDaemon();

    const view = render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe targetKey="first" client={daemon.client} outputMute={outputMute} />
      </I18nextProvider>,
    );

    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(daemon.started).toHaveLength(1);
    expect(outputMute.calls).toEqual(["mute"]);

    // Buffer a partial (< 1s) PCM frame in Recording A.
    await act(async () => {
      mic.deliverPcmFrame();
    });
    expect(latestHandle.current!.volume).toBeGreaterThan(0);

    // Hold Recording A's AudioContext.close() open across abandon() and Recording B start.
    const closeA = mic.holdNextClose();
    act(() => {
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <DictationProbe targetKey="second" client={daemon.client} outputMute={outputMute} />
        </I18nextProvider>,
      );
    });
    await closeA.started;

    expect(outputMute.calls).toEqual(["mute", "restore"]);
    expect(daemon.cancelled).toEqual([daemon.started[0]]);

    // Start Recording B before Recording A's close() completes.
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(daemon.started).toHaveLength(2);
    expect(outputMute.calls).toEqual(["mute", "restore", "mute"]);

    // Now finish Recording A's close(). Its buffered PCM must not leak into B,
    // and its late teardown must not release B's mute claim.
    await act(async () => {
      closeA.release();
      await closeA.settled;
    });

    expect(daemon.chunks).toEqual([]);
    expect(outputMute.calls).toEqual(["mute", "restore", "mute"]);

    // Stopping Recording B releases B's mute claim cleanly.
    await act(async () => {
      await latestHandle.current!.cancelDictation();
    });
    expect(outputMute.calls).toEqual(["mute", "restore", "mute", "restore"]);
  });

  it("encodes Uint8Array capture chunks to base64 in transport and delivers transcript on confirm", async () => {
    const mic = installSyntheticMicrophone();
    const transcripts = createTranscriptCollector();
    const daemon = createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => ({ dictationId, text: "hello" }),
    });
    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="first"
          client={daemon.client}
          muteAudioWhileDictating={false}
          onTranscript={transcripts.onTranscript}
        />
      </I18nextProvider>,
    );
    const transcriptPromise = transcripts.next();
    await act(async () => {
      await latestHandle.current!.startDictation();
      mic.deliverPcmFrame();
      await latestHandle.current!.confirmDictation();
      await transcriptPromise;
    });
    expect(await transcriptPromise).toBe("hello");
    expect(daemon.chunks).toEqual([{ dictationId: daemon.started[0], seq: 0 }]);
    expect(atob(daemon.chunkPayloads[0].audio).length).toBeGreaterThan(0);
    expect(latestHandle.current!.status).toEqual({ kind: "idle" });
    expect(latestHandle.current!.hasBufferedAudio).toBe(false);
  });

  it("keeps microphone live and preserves audio when start times out or races Confirm", async () => {
    const audioSource = createFakeDictationAudioSource();
    const outputMute = createFakeOutputMute();
    const hungStart = createDeferred<void>();
    const transcripts = createTranscriptCollector();
    let startCalls = 0;

    const daemon = createFakeDictationDaemon({
      startDictationStream: () => {
        startCalls += 1;
        if (startCalls === 1) {
          return hungStart.promise;
        }
        return Promise.resolve();
      },
      finishDictationStream: async (dictationId) => ({
        dictationId,
        text: "survived start timeout",
      }),
    });

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="first"
          client={daemon.client}
          outputMute={outputMute}
          createAudioSource={audioSource.factory}
          onTranscript={transcripts.onTranscript}
        />
      </I18nextProvider>,
    );

    // Emit an early PCM frame before start() even resolves to prove recording starts first.
    const earlyBytes = new Uint8Array([1, 2, 3, 4]);
    audioSource.setNextStart(async () => {
      audioSource.emitPcm(earlyBytes);
    });

    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    await daemon.waitFor(() => daemon.started.length === 1);

    // Stream start is hung, yet recording is active, mic is live, and early bytes are buffered.
    expect(latestHandle.current!.isRecording).toBe(true);
    expect(latestHandle.current!.recordingPhase).toBe("recording");
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);
    expect(latestHandle.current!.transportState).toEqual({ kind: "starting" });
    expect(outputMute.calls).toEqual(["mute"]);

    // Deliver a second chunk, then confirm while stream 1 start is still hung.
    const secondBytes = new Uint8Array([5, 6, 7, 8]);
    act(() => {
      audioSource.emitPcm(secondBytes);
    });
    const transcriptPromise = transcripts.next();
    await act(async () => {
      await latestHandle.current!.confirmDictation();
    });
    await daemon.waitFor(() => daemon.finishing.length === 1);

    // Stale start timeout from stream 1 rejects after confirm; must not wipe audio or status.
    await act(async () => {
      hungStart.reject(
        new DictationStreamError("Timed out starting dictation stream (15000ms)", {
          retryable: true,
        }),
      );
      await Promise.allSettled([hungStart.promise]);
      await transcriptPromise;
    });

    expect(await transcriptPromise).toBe("survived start timeout");
    expect(daemon.cancelled).toEqual([daemon.started[0]]);
    expect(daemon.started).toHaveLength(2);
    expect(daemon.chunkPayloads.filter((c) => c.dictationId === daemon.started[1])).toHaveLength(2);
    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("retries mid-stream chunk rejection and replays identical buffered audio without stopping capture", async () => {
    const audioSource = createFakeDictationAudioSource();
    const transcripts = createTranscriptCollector();
    let failedFirstChunk = false;

    const daemon = createFakeDictationDaemon({
      sendDictationStreamChunk: (dictationId, seq) => {
        if (!failedFirstChunk && seq === 0) {
          failedFirstChunk = true;
          return Promise.reject(new Error("WebSocket frame send failed"));
        }
        return Promise.resolve();
      },
      finishDictationStream: async (dictationId) => ({
        dictationId,
        text: "recovered after chunk rejection",
      }),
    });

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="first"
          client={daemon.client}
          muteAudioWhileDictating={false}
          createAudioSource={audioSource.factory}
          onTranscript={transcripts.onTranscript}
        />
      </I18nextProvider>,
    );

    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    await daemon.waitFor(() => daemon.started.length === 1);

    const chunkA = new Uint8Array([10, 20, 30, 40]);
    const chunkB = new Uint8Array([50, 60, 70, 80]);
    const hasFirstCancel = () => daemon.cancelled.length === 1;
    await act(async () => {
      audioSource.emitPcm(chunkA);
      await daemon.waitFor(hasFirstCancel);
    });

    // Recording stayed live while transport entered retrying.
    expect(latestHandle.current!.isRecording).toBe(true);
    expect(latestHandle.current!.recordingPhase).toBe("recording");
    expect(latestHandle.current!.transportState.kind).toBe("retrying");

    act(() => {
      audioSource.emitPcm(chunkB);
    });

    // Confirm uses fresh retry budget immediately and replays both chunks identically.
    const transcriptPromise = transcripts.next();
    await act(async () => {
      await latestHandle.current!.confirmDictation();
      await transcriptPromise;
    });

    expect(await transcriptPromise).toBe("recovered after chunk rejection");
    const firstAttemptPayload = daemon.chunkPayloads.find(
      (c) => c.dictationId === daemon.started[0] && c.seq === 0,
    );
    const replayPayloads = daemon.chunkPayloads.filter((c) => c.dictationId === daemon.started[1]);
    expect(replayPayloads.map((c) => c.seq)).toEqual([0, 1]);
    expect(replayPayloads[0]?.audio).toBe(firstAttemptPayload?.audio);
  });

  it("supports offline Start + Confirm with auto-transcription on reconnect, and Cancel while processing offline", async () => {
    const audioSource = createFakeDictationAudioSource();
    const transcripts = createTranscriptCollector();

    const daemon = createFakeDictationDaemon({
      connected: false,
      finishDictationStream: async (dictationId) => ({
        dictationId,
        text: "offline recording delivered",
      }),
    });

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="first"
          client={daemon.client}
          muteAudioWhileDictating={false}
          createAudioSource={audioSource.factory}
          onTranscript={transcripts.onTranscript}
        />
      </I18nextProvider>,
    );

    // 1. Offline Start -> record -> Offline Confirm -> reconnect auto-transcribes.
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(latestHandle.current!.isRecording).toBe(true);
    expect(latestHandle.current!.transportState).toEqual({ kind: "waiting_for_connection" });
    expect(daemon.started).toEqual([]);

    act(() => {
      audioSource.emitPcm(new Uint8Array([11, 22, 33, 44]));
    });
    await act(async () => {
      await latestHandle.current!.confirmDictation();
    });
    expect(latestHandle.current!.isRecording).toBe(false);
    expect(latestHandle.current!.isProcessing).toBe(true);
    expect(latestHandle.current!.status).toEqual({ kind: "uploading" });
    expect(latestHandle.current!.recordingPhase).toBe("stopped");
    expect(latestHandle.current!.transportState).toEqual({ kind: "waiting_for_connection" });
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);

    const firstTranscript = transcripts.next();
    await act(async () => {
      daemon.setConnected(true);
      await firstTranscript;
    });
    expect(transcripts.all).toEqual(["offline recording delivered"]);
    expect(latestHandle.current!.status).toEqual({ kind: "idle" });
    expect(latestHandle.current!.hasBufferedAudio).toBe(false);

    // 2. Offline Start -> Offline Confirm -> Cancel while processing discards cleanly.
    const startsBefore = daemon.started.length;
    act(() => {
      daemon.setConnected(false);
    });
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    act(() => {
      audioSource.emitPcm(new Uint8Array([55, 66, 77, 88]));
    });
    await act(async () => {
      await latestHandle.current!.confirmDictation();
    });
    expect(latestHandle.current!.isProcessing).toBe(true);
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);

    await act(async () => {
      await latestHandle.current!.cancelDictation();
    });
    expect(latestHandle.current!.isProcessing).toBe(false);
    expect(latestHandle.current!.status).toEqual({ kind: "idle" });
    expect(latestHandle.current!.recordingPhase).toBe("idle");
    expect(latestHandle.current!.hasBufferedAudio).toBe(false);

    // Reconnecting after cancel must not transmit discarded audio.
    act(() => {
      daemon.setConnected(true);
    });
    expect(daemon.started).toHaveLength(startsBefore);
    expect(transcripts.all).toEqual(["offline recording delivered"]);
  });

  it("refuses to wipe a failed recording on startDictation and retries cleanly via retryFailedDictation", async () => {
    const audioSource = createFakeDictationAudioSource();
    const transcripts = createTranscriptCollector();
    let failOnce = true;

    const daemon = createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => {
        if (failOnce) {
          failOnce = false;
          throw new DictationStreamError("Speech model unavailable", { retryable: false });
        }
        return { dictationId, text: "retried without wiping" };
      },
    });

    const problems = createProblemCollector();

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="first"
          client={daemon.client}
          muteAudioWhileDictating={false}
          createAudioSource={audioSource.factory}
          onTranscript={transcripts.onTranscript}
          onProblem={problems.onProblem}
        />
      </I18nextProvider>,
    );

    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    act(() => {
      audioSource.emitPcm(new Uint8Array([9, 8, 7, 6]));
    });
    const hasFirstFinish = () => daemon.finishing.length === 1;
    await act(async () => {
      await latestHandle.current!.confirmDictation();
      await daemon.waitFor(hasFirstFinish);
    });

    expect(latestHandle.current!.status).toEqual({ kind: "failed" });
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);

    expect(problems.all).toEqual([{ kind: "failed", reason: "Speech model unavailable" }]);

    // Attempting to start a new recording must not wipe buffered failed audio.
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(latestHandle.current!.status).toEqual({ kind: "failed" });
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);

    // Retrying replays the preserved audio and completes.
    const transcriptPromise = transcripts.next();
    await act(async () => {
      await latestHandle.current!.retryFailedDictation();
      await transcriptPromise;
    });
    expect(await transcriptPromise).toBe("retried without wiping");
  });

  it("preserves capture interruption during in-flight confirmDictation stop() and retries on unified path", async () => {
    const audioSource = createFakeDictationAudioSource();
    const outputMute = createFakeOutputMute();
    const stopGate = createDeferred<void>();
    const stopEntered = createDeferred<void>();
    const transcripts = createTranscriptCollector();

    const daemon = createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => ({
        dictationId,
        text: "recovered after interruption",
      }),
    });

    const problems = createProblemCollector();

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="first"
          client={daemon.client}
          outputMute={outputMute}
          createAudioSource={audioSource.factory}
          onTranscript={transcripts.onTranscript}
          onProblem={problems.onProblem}
        />
      </I18nextProvider>,
    );

    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    act(() => {
      audioSource.emitPcm(new Uint8Array([1, 3, 5, 7]));
    });
    await daemon.waitFor(() => daemon.chunks.length === 1);

    audioSource.setNextStop(async () => {
      stopEntered.resolve();
      await stopGate.promise;
    });

    let confirmPromise!: Promise<void>;
    act(() => {
      confirmPromise = latestHandle.current!.confirmDictation();
    });
    await stopEntered.promise;

    // Interruption arrives while confirmDictation()'s stop() is still awaiting.
    act(() => {
      audioSource.triggerInterruption();
    });
    expect(latestHandle.current!.status).toEqual({ kind: "failed" });
    expect(problems.all).toEqual([{ kind: "interrupted" }]);
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);
    expect(latestHandle.current!.transportState.kind).toBe("failed");
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    // Now stop() resolves; confirmDictation() must NOT overwrite the interruption failure.
    await act(async () => {
      stopGate.resolve();
      await confirmPromise;
    });

    expect(latestHandle.current!.status).toEqual({ kind: "failed" });
    expect(latestHandle.current!.isProcessing).toBe(false);
    expect(daemon.finishing).toEqual([]);
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);

    // Unified retry path recovers the buffered audio cleanly.
    const transcriptPromise = transcripts.next();
    await act(async () => {
      await latestHandle.current!.retryFailedDictation();
      await transcriptPromise;
    });
    expect(await transcriptPromise).toBe("recovered after interruption");
    expect(problems.all).toHaveLength(1);
    expect(daemon.finishing).toHaveLength(1);
  });

  it("keeps the next target's processing state intact when a previous target's stop() settles late", async () => {
    const mic = installSyntheticMicrophone();
    const transcripts = createTranscriptCollector();
    const daemon = createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => ({
        dictationId,
        text: "target B transcript",
      }),
    });

    const view = render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="first"
          client={daemon.client}
          muteAudioWhileDictating={false}
          onTranscript={transcripts.onTranscript}
        />
      </I18nextProvider>,
    );

    // Start and begin Confirm in target A with AudioContext.close() held open.
    await act(async () => {
      await latestHandle.current!.startDictation();
      mic.deliverPcmFrame();
    });
    const closeA = mic.holdNextClose();
    let confirmA!: Promise<void>;
    act(() => {
      confirmA = latestHandle.current!.confirmDictation();
    });
    await closeA.started;

    // During microphone shutdown, active predicates already report processing (not recording).
    expect(latestHandle.current!.isRecordingActive()).toBe(false);
    expect(latestHandle.current!.isProcessingActive()).toBe(true);

    // Switch to target B, record, and begin Confirm in target B with a second held close.
    act(() => {
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <DictationProbe
            targetKey="second"
            client={daemon.client}
            muteAudioWhileDictating={false}
            onTranscript={transcripts.onTranscript}
          />
        </I18nextProvider>,
      );
    });
    await act(async () => {
      await latestHandle.current!.startDictation();
      mic.deliverPcmFrame();
    });
    const closeB = mic.holdNextClose();
    let confirmB!: Promise<void>;
    act(() => {
      confirmB = latestHandle.current!.confirmDictation();
    });
    await closeB.started;
    expect(latestHandle.current!.isProcessing).toBe(true);
    expect(latestHandle.current!.status).toEqual({ kind: "uploading" });

    // Target A's stale close settles before target B's; target B must stay uploading/processing.
    await act(async () => {
      closeA.release();
      await closeA.settled;
      await confirmA;
    });
    expect(latestHandle.current!.isProcessing).toBe(true);
    expect(latestHandle.current!.isProcessingActive()).toBe(true);
    expect(latestHandle.current!.isRecordingActive()).toBe(false);
    expect(latestHandle.current!.status).toEqual({ kind: "uploading" });

    // Target B's close settles and finishes cleanly.
    const transcriptPromise = transcripts.next();
    await act(async () => {
      closeB.release();
      await closeB.settled;
      await confirmB;
      await transcriptPromise;
    });
    expect(await transcriptPromise).toBe("target B transcript");
  });

  it("gates canSaveRecording across states and saves WAV parts non-destructively without breaking Retry", async () => {
    const audioSource = createFakeDictationAudioSource();
    const savedFiles = createSavedFileCollector();
    const transcripts = createTranscriptCollector();
    let finishAttempt = 0;
    const holdFinish: {
      resolve?: (value: { dictationId: string; text: string }) => void;
    } = {};
    const daemon = createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => {
        finishAttempt += 1;
        if (finishAttempt === 1) {
          return new Promise<{ dictationId: string; text: string }>((resolve) => {
            holdFinish.resolve = resolve;
          });
        }
        if (finishAttempt === 2) {
          return { dictationId, text: "" };
        }
        return { dictationId, text: "recovered after save" };
      },
    });

    const pcmA = new Uint8Array(new Int16Array([10, -20, 30]).buffer);
    const pcmB = new Uint8Array(new Int16Array([40, -50]).buffer);
    const hasFirstFinish = () => daemon.finishing.length === 1;
    const hasSecondFinish = () => daemon.finishing.length === 2;

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="save-states"
          client={daemon.client}
          muteAudioWhileDictating={false}
          onTranscript={transcripts.onTranscript}
          createAudioSource={audioSource.factory}
          saveLocalFile={savedFiles.saveLocalFile}
        />
      </I18nextProvider>,
    );

    // Idle -> cannot save.
    expect(latestHandle.current!.canSaveRecording).toBe(false);

    // Live recording & paused -> cannot save even with buffered audio.
    await act(async () => {
      await latestHandle.current!.startDictation();
      audioSource.emitPcm(pcmA);
      audioSource.emitPcm(pcmB);
    });
    expect(latestHandle.current!.status).toEqual({ kind: "recording" });
    expect(latestHandle.current!.canSaveRecording).toBe(false);

    act(() => audioSource.setPaused(true));
    expect(latestHandle.current!.status).toEqual({ kind: "paused" });
    expect(latestHandle.current!.canSaveRecording).toBe(false);
    act(() => audioSource.setPaused(false));

    // Normal fast online finalizing -> cannot save (avoids flashing Download on happy path).
    await act(async () => {
      await latestHandle.current!.confirmDictation();
      await daemon.waitFor(hasFirstFinish);
    });
    expect(latestHandle.current!.status).toEqual({ kind: "uploading" });
    expect(latestHandle.current!.transportState.kind).toBe("finalizing");
    expect(latestHandle.current!.canSaveRecording).toBe(false);
    await act(async () => {
      await latestHandle.current!.saveDictationRecording();
    });
    expect(savedFiles.saved).toEqual([]);

    // Going offline while stopped & waiting -> canSaveRecording becomes true.
    act(() => daemon.setConnected(false));
    expect(latestHandle.current!.status).toEqual({ kind: "uploading" });
    expect(latestHandle.current!.transportState).toEqual({ kind: "waiting_for_connection" });
    expect(latestHandle.current!.canSaveRecording).toBe(true);

    // Saving exports a multi-part WAV without mutating or clearing the recording.
    await act(async () => {
      await latestHandle.current!.saveDictationRecording();
    });
    expect(savedFiles.saved).toHaveLength(1);
    expect(savedFiles.saved[0].mimeType).toBe("audio/wav");
    expect(savedFiles.saved[0].fileName).toMatch(/^dictation-\d{4}-\d{2}-\d{2}-\d{6}\.wav$/);
    expect(Array.isArray(savedFiles.saved[0].parts)).toBe(true);
    const parts = savedFiles.saved[0].parts as readonly Uint8Array[];
    expect(parts).toHaveLength(3);
    expect(parts[0].byteLength).toBe(44);
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const wav = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      wav.set(part, offset);
      offset += part.byteLength;
    }
    const parsed = parsePcm16Wav(wav.buffer as ArrayBuffer);
    expect(parsed?.sampleRate).toBe(16000);
    expect(Array.from(parsed?.samples ?? [])).toEqual([10, -20, 30, 40, -50]);
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);
    expect(latestHandle.current!.status).toEqual({ kind: "uploading" });

    // Reconnecting returns to finalizing (canSaveRecording flips back to false) and lands empty("no-transcript").
    holdFinish.resolve?.({ dictationId: "stale", text: "ignored" });
    await act(async () => {
      daemon.setConnected(true);
      await daemon.waitFor(hasSecondFinish);
    });
    expect(latestHandle.current!.status).toEqual({ kind: "empty" });
    expect(latestHandle.current!.canSaveRecording).toBe(true);

    // Save again from empty("no-transcript"), then Retry succeeds with the preserved audio.
    await act(async () => {
      await latestHandle.current!.saveDictationRecording();
    });
    expect(savedFiles.saved).toHaveLength(2);
    const transcriptPromise = transcripts.next();
    await act(async () => {
      await latestHandle.current!.retryFailedDictation();
      await transcriptPromise;
    });
    expect(await transcriptPromise).toBe("recovered after save");
    expect(latestHandle.current!.status).toEqual({ kind: "idle" });
    expect(latestHandle.current!.canSaveRecording).toBe(false);
  });

  it("enables canSaveRecording on interruption with buffered audio and disables it without audio", async () => {
    const audioSource = createFakeDictationAudioSource();
    const daemon = createFakeDictationDaemon();

    render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe
          targetKey="interrupted-save"
          client={daemon.client}
          muteAudioWhileDictating={false}
          createAudioSource={audioSource.factory}
        />
      </I18nextProvider>,
    );

    // Interruption without audio closes cleanly; cannot save.
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    act(() => audioSource.triggerInterruption());
    expect(latestHandle.current!.status).toEqual({ kind: "idle" });
    expect(latestHandle.current!.canSaveRecording).toBe(false);

    // Interruption with buffered audio keeps the recording and enables save + retry.
    await act(async () => {
      await latestHandle.current!.startDictation();
      audioSource.emitPcm(new Uint8Array(new Int16Array([1, 2, 3]).buffer));
    });
    act(() => audioSource.triggerInterruption());
    expect(latestHandle.current!.status).toEqual({ kind: "failed" });
    expect(latestHandle.current!.hasBufferedAudio).toBe(true);
    expect(latestHandle.current!.canSaveRecording).toBe(true);
  });
});

function recordAudioSegment(segment: Uint8Array) {
  latestAudioSource.segments.push(segment);
}

function AudioSourceProbe() {
  latestAudioSource.current = useDictationAudioSource({ onPcmSegment: recordAudioSegment });
  return null;
}

describe("useDictationAudioSource", () => {
  it("flushes buffered PCM on normal stop and stays silent when discarded during an in-flight stop", async () => {
    const mic = installSyntheticMicrophone();
    render(<AudioSourceProbe />);

    // Control: non-discard stop flushes buffered PCM once close settles.
    await act(async () => {
      await latestAudioSource.current!.start();
      mic.deliverPcmFrame();
    });
    const normalClose = mic.holdNextClose();
    let normalStop!: Promise<void>;
    act(() => {
      normalStop = latestAudioSource.current!.stop();
    });
    await normalClose.started;
    normalClose.release();
    await act(async () => {
      await normalClose.settled;
      await normalStop;
    });
    expect(latestAudioSource.segments).toHaveLength(1);
    expect(latestAudioSource.segments[0]).toBeInstanceOf(Uint8Array);
    expect(latestAudioSource.segments[0].byteLength).toBeGreaterThan(0);

    // Discard during an in-flight non-discard stop invalidates the pending flush.
    latestAudioSource.segments.length = 0;
    await act(async () => {
      await latestAudioSource.current!.start();
      mic.deliverPcmFrame();
    });
    const discardedClose = mic.holdNextClose();
    let inFlightStop!: Promise<void>;
    act(() => {
      inFlightStop = latestAudioSource.current!.stop();
    });
    await discardedClose.started;
    await act(async () => {
      await latestAudioSource.current!.stop({ discard: true });
    });
    discardedClose.release();
    await act(async () => {
      await discardedClose.settled;
      await inFlightStop;
    });
    expect(latestAudioSource.segments).toEqual([]);
  });
});
