import { act, cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { microphoneOwners } from "@/audio/microphone-owners";
import type { OutputMute } from "@/audio/output-mute";
import { useDictation, type UseDictationResult } from "@/hooks/use-dictation";
import { useDictationAudioSource } from "@/hooks/use-dictation-audio-source";
import type { DictationAudioSource } from "@/hooks/use-dictation-audio-source.types";
import type { DictationClient } from "@/hooks/use-dictation.shared";
import { i18n } from "@/i18n/i18next";
import { createDeferred, type Deferred } from "@/test-utils/deferred";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";

const latestHandle: { current: UseDictationResult | null } = { current: null };
const latestAudioSource: { current: DictationAudioSource | null; segments: string[] } = {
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

interface CloseHandle {
  started: Promise<void>;
  release: () => void;
  settled: Promise<void>;
}

interface HeldCloseEntry {
  gate: Deferred<void>;
  started: Deferred<void>;
  settled: Deferred<void>;
}

function installSyntheticMicrophone() {
  const fixtureContext = new AudioContext();
  const { stream } = fixtureContext.createMediaStreamDestination();
  const originalGetUserMedia = Object.getOwnPropertyDescriptor(
    navigator.mediaDevices,
    "getUserMedia",
  );
  const originalCreateScriptProcessor = AudioContext.prototype.createScriptProcessor;
  const originalClose = AudioContext.prototype.close;
  const tracks: MediaStreamTrack[] = [];
  const closeQueue: HeldCloseEntry[] = [];
  const heldCloses: HeldCloseEntry[] = [];
  const unheldCloses: Array<Promise<void>> = [];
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

  AudioContext.prototype.close = function () {
    const pending = closeQueue.shift();
    if (!pending) {
      const closed = originalClose.call(this);
      unheldCloses.push(closed);
      return closed;
    }
    heldCloses.push(pending);
    pending.started.resolve();
    return (async () => {
      await pending.gate.promise;
      await originalClose.call(this);
      pending.settled.resolve();
    })();
  };

  onTestFinished(async () => {
    for (const pending of closeQueue) {
      pending.gate.resolve();
    }
    for (const pending of heldCloses) {
      pending.gate.resolve();
    }
    await Promise.allSettled([
      ...unheldCloses,
      ...heldCloses.map((pending) => pending.settled.promise),
    ]);
    AudioContext.prototype.createScriptProcessor = originalCreateScriptProcessor;
    AudioContext.prototype.close = originalClose;
    if (originalGetUserMedia) {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", originalGetUserMedia);
    } else {
      Reflect.deleteProperty(navigator.mediaDevices, "getUserMedia");
    }
    for (const track of tracks) {
      track.stop();
    }
    await originalClose.call(fixtureContext);
  });

  return {
    holdNextClose(): CloseHandle {
      const entry: HeldCloseEntry = {
        gate: createDeferred<void>(),
        started: createDeferred<void>(),
        settled: createDeferred<void>(),
      };
      closeQueue.push(entry);
      return {
        started: entry.started.promise,
        release: () => entry.gate.resolve(),
        settled: entry.settled.promise,
      };
    },
    deliverPcmFrame() {
      if (!latestProcessor?.onaudioprocess) {
        throw new Error("Expected active ScriptProcessorNode");
      }
      const inputBuffer = fixtureContext.createBuffer(1, 4096, fixtureContext.sampleRate);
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
  client?: DictationClient | null;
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

  it("stops a plugin recording on start and gives the microphone back however dictation ends", async () => {
    const mic = installSyntheticMicrophone();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe targetKey="first" outputMute={createFakeOutputMute()} />
      </I18nextProvider>,
    );
    const pluginCanRecord = () => {
      const claim = microphoneOwners.claimForPlugin(async () => undefined);
      claim?.release();
      return claim !== null;
    };
    const startDictation = () =>
      act(async () => {
        await latestHandle.current!.startDictation();
      });

    // 1. Dictation takes the microphone from a running plugin recording; cancel gives it back.
    let pluginStops = 0;
    expect(
      microphoneOwners.claimForPlugin(async () => {
        pluginStops += 1;
      }),
    ).not.toBeNull();
    await startDictation();
    expect(pluginStops).toBe(1);
    expect(pluginCanRecord()).toBe(false);
    await act(async () => {
      await latestHandle.current!.cancelDictation();
    });
    expect(pluginCanRecord()).toBe(true);

    // 2. The microphone goes away while dictating (e.g. USB unplug).
    await startDictation();
    expect(pluginCanRecord()).toBe(false);
    await act(async () => {
      mic.endLatestTrack();
    });
    expect(pluginCanRecord()).toBe(true);

    // 3. The composer unmounts while dictating.
    await startDictation();
    expect(pluginCanRecord()).toBe(false);
    await act(async () => {
      view.unmount();
    });
    expect(pluginCanRecord()).toBe(true);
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
});

function recordAudioSegment(segment: string) {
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
