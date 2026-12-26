import { act, cleanup, render } from "@testing-library/react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { Profiler } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import type { OutputMute } from "@/audio/output-mute";
import type { DictationStreamClient } from "@/dictation/dictation-stream-sender";
import { useDictation, type UseDictationResult } from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";

const latestHandle: { current: UseDictationResult | null } = { current: null };

afterEach(() => {
  latestHandle.current = null;
  cleanup();
});

const NOOP = () => {};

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

function createConnectedDictationClient() {
  const rawListeners = new Set<(message: SessionOutboundMessage) => void>();
  const started: string[] = [];
  const cancelled: string[] = [];
  const chunks: Array<{ dictationId: string; seq: number }> = [];

  const client: DictationStreamClient & {
    subscribeConnectionStatus: (listener: (status: { status: string }) => void) => () => void;
    on: (event: string, listener: (message: SessionOutboundMessage) => void) => () => void;
  } = {
    isConnected: true,
    subscribeConnectionStatus: () => () => {},
    on: () => () => {},
    subscribeRawMessages: (listener) => {
      rawListeners.add(listener);
      return () => rawListeners.delete(listener);
    },
    startDictationStream: async (dictationId) => {
      started.push(dictationId);
    },
    sendDictationStreamChunk: (dictationId, seq) => {
      chunks.push({ dictationId, seq });
    },
    finishDictationStream: async (dictationId) => ({ dictationId, text: "" }),
    cancelDictationStream: (dictationId) => {
      cancelled.push(dictationId);
    },
  };

  return {
    client: client as unknown as DaemonClient,
    started,
    cancelled,
    chunks,
  };
}

function installSyntheticMicrophone() {
  const context = new AudioContext();
  const { stream } = context.createMediaStreamDestination();
  const originalGetUserMedia = Object.getOwnPropertyDescriptor(
    navigator.mediaDevices,
    "getUserMedia",
  );
  const originalCreateScriptProcessor = AudioContext.prototype.createScriptProcessor;
  const tracks: MediaStreamTrack[] = [];
  let latestProcessor: ScriptProcessorNode | null = null;

  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      const opening = stream.clone();
      tracks.push(...opening.getTracks());
      return opening;
    },
  });

  AudioContext.prototype.createScriptProcessor = function (...args) {
    const processor = originalCreateScriptProcessor.apply(this, args);
    latestProcessor = processor;
    return processor;
  };

  onTestFinished(async () => {
    AudioContext.prototype.createScriptProcessor = originalCreateScriptProcessor;
    if (originalGetUserMedia) {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", originalGetUserMedia);
    } else {
      Reflect.deleteProperty(navigator.mediaDevices, "getUserMedia");
    }
    for (const track of tracks) {
      track.stop();
    }
    await context.close();
  });

  return {
    deliverPcmFrame() {
      if (!latestProcessor?.onaudioprocess) {
        throw new Error("Expected active ScriptProcessorNode");
      }
      const inputBuffer = context.createBuffer(1, 4096, context.sampleRate);
      inputBuffer.getChannelData(0).fill(0.25);
      latestProcessor.onaudioprocess({ inputBuffer } as AudioProcessingEvent);
    },
    endLatestTrack() {
      const track = tracks.at(-1);
      track?.dispatchEvent(new Event("ended"));
    },
  };
}

function DictationProbe({
  targetKey,
  client = null,
  muteAudioWhileDictating = true,
  outputMute,
}: {
  targetKey: string;
  client?: DaemonClient | null;
  muteAudioWhileDictating?: boolean;
  outputMute?: OutputMute;
}) {
  const handle = useDictation({
    targetKey,
    client,
    onTranscript: NOOP,
    muteAudioWhileDictating,
    outputMute,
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
    const daemon = createConnectedDictationClient();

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

    await act(async () => {
      mic.endLatestTrack();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(outputMute.calls).toEqual(["mute", "restore"]);
    expect(daemon.cancelled).toEqual([daemon.started[0]]);
    expect(daemon.started).toHaveLength(1);
    expect(daemon.chunks).toEqual([]);
  });
});
