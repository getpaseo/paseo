import { describe, expect, it, onTestFinished } from "vitest";
import { createDeferred, type Deferred } from "@/test-utils/deferred";
import { createDictationAudioSource } from "./audio-source.web";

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
  const originalCreateMediaStreamSource = AudioContext.prototype.createMediaStreamSource;
  const originalCreateScriptProcessor = AudioContext.prototype.createScriptProcessor;
  const originalClose = AudioContext.prototype.close;
  const tracks: MediaStreamTrack[] = [];
  const closeQueue: HeldCloseEntry[] = [];
  const heldCloses: HeldCloseEntry[] = [];
  const unheldCloses: Array<Promise<void>> = [];
  let latestProcessor: ScriptProcessorNode | null = null;
  let failCreateMediaStreamSource = false;

  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      const opening = stream.clone();
      tracks.push(...opening.getTracks());
      return opening;
    },
  });

  AudioContext.prototype.createMediaStreamSource = function (...args) {
    if (failCreateMediaStreamSource) {
      throw new Error("MediaStreamAudioSourceNode unavailable");
    }
    return originalCreateMediaStreamSource.apply(this, args);
  };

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
    AudioContext.prototype.createMediaStreamSource = originalCreateMediaStreamSource;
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
    setFailCreateMediaStreamSource(value: boolean) {
      failCreateMediaStreamSource = value;
    },
    holdNextClose() {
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
    deliverPcmFrame(sampleCount = 4096) {
      if (!latestProcessor?.onaudioprocess) {
        throw new Error("Expected active ScriptProcessorNode");
      }
      const inputBuffer = fixtureContext.createBuffer(1, sampleCount, fixtureContext.sampleRate);
      inputBuffer.getChannelData(0).fill(0.25);
      latestProcessor.onaudioprocess({ inputBuffer } as AudioProcessingEvent);
    },
    endLatestTrack() {
      tracks.at(-1)?.dispatchEvent(new Event("ended"));
    },
  };
}

function createPcm16WavBlob(samples: Int16Array, sampleRate = 16000): Blob {
  const dataSize = samples.byteLength;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  new Uint8Array(buffer, 44).set(
    new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
  );
  return new Blob([buffer], { type: "audio/wav" });
}

describe("createDictationAudioSource (web)", () => {
  it("emits raw Uint8Array PCM16 segments on normal stop and stays silent when discarded", async () => {
    const mic = installSyntheticMicrophone();
    const segments: Uint8Array[] = [];
    const volumes: number[] = [];

    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => segments.push(pcm),
      onVolumeChange: (v) => volumes.push(v),
    });

    // Normal stop flushes pending PCM as a raw Uint8Array.
    await source.start();
    mic.deliverPcmFrame();
    expect(source.getVolume()).toBeGreaterThan(0);

    await source.stop();
    expect(source.getVolume()).toBe(0);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(segments[0].byteLength).toBeGreaterThan(0);
    expect(segments[0].byteLength % 2).toBe(0);
    expect(volumes.at(-1)).toBe(0);

    // Discard during an in-flight non-discard stop suppresses the pending flush.
    segments.length = 0;
    await source.start();
    mic.deliverPcmFrame();
    const closeA = mic.holdNextClose();
    const stopA = source.stop();
    await closeA.started;
    await source.stop({ discard: true });
    closeA.release();
    await closeA.settled;
    await stopA;

    expect(segments).toEqual([]);
  });

  it("isolates capture generations so Recording A's delayed flush never reaches Recording B", async () => {
    const mic = installSyntheticMicrophone();
    const segments: Uint8Array[] = [];

    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => segments.push(pcm),
    });

    await source.start();
    mic.deliverPcmFrame();

    const closeA = mic.holdNextClose();
    const stopA = source.stop();
    await closeA.started;

    // Start Recording B before Recording A's AudioContext.close() resolves.
    await source.start();
    expect(segments).toEqual([]);

    closeA.release();
    await closeA.settled;
    await stopA;

    expect(segments).toEqual([]);

    await source.stop({ discard: true });
  });

  it("stops and discards buffered PCM when the microphone track ends unexpectedly", async () => {
    const mic = installSyntheticMicrophone();
    const segments: Uint8Array[] = [];
    let interruptions = 0;

    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => segments.push(pcm),
      onInterruption: () => {
        interruptions += 1;
      },
    });

    await source.start();
    mic.deliverPcmFrame();
    expect(source.getVolume()).toBeGreaterThan(0);

    const closeA = mic.holdNextClose();
    mic.endLatestTrack();
    await closeA.started;
    closeA.release();
    await closeA.settled;

    expect(interruptions).toBe(1);
    expect(source.getVolume()).toBe(0);
    expect(segments).toEqual([]);
  });

  it("supports MediaRecorder fallback emitting raw Uint8Array WAV PCM and respecting discard", async () => {
    const mic = installSyntheticMicrophone();
    mic.setFailCreateMediaStreamSource(true);

    const originalMediaRecorder = (window as Window & { MediaRecorder?: typeof MediaRecorder })
      .MediaRecorder;
    const stopGateRef: { current: Deferred<void> | null } = { current: null };

    class FakeMediaRecorder extends EventTarget {
      state: RecordingState = "inactive";
      mimeType = "audio/wav";
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        const emit = () => {
          const pcm = new Int16Array(400);
          pcm.fill(1234);
          this.ondataavailable?.({ data: createPcm16WavBlob(pcm, 16000) } as BlobEvent);
          this.dispatchEvent(new Event("stop"));
        };
        if (stopGateRef.current) {
          void stopGateRef.current.promise.then(emit);
        } else {
          emit();
        }
      }
    }

    (window as Window & { MediaRecorder?: typeof MediaRecorder }).MediaRecorder =
      FakeMediaRecorder as unknown as typeof MediaRecorder;
    onTestFinished(() => {
      (window as Window & { MediaRecorder?: typeof MediaRecorder }).MediaRecorder =
        originalMediaRecorder;
    });

    const segments: Uint8Array[] = [];
    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => segments.push(pcm),
    });

    await source.start();
    await source.stop();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(segments[0].byteLength).toBe(800);

    // Discard during in-flight MediaRecorder stop suppresses decoded PCM.
    segments.length = 0;
    stopGateRef.current = createDeferred<void>();
    await source.start();
    const stopPromise = source.stop();
    await source.stop({ discard: true });
    stopGateRef.current.resolve();
    await stopPromise;

    expect(segments).toEqual([]);
  });

  it("handles multiple start/stop cycles and destroy()", async () => {
    const mic = installSyntheticMicrophone();
    const segments: Uint8Array[] = [];

    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => segments.push(pcm),
    });

    for (let i = 0; i < 3; i += 1) {
      await source.start();
      mic.deliverPcmFrame();
      await source.stop();
    }

    expect(segments).toHaveLength(3);
    for (const seg of segments) {
      expect(seg).toBeInstanceOf(Uint8Array);
    }

    await source.start();
    mic.deliverPcmFrame();
    await source.destroy();
    expect(source.getVolume()).toBe(0);
    expect(segments).toHaveLength(3);
  });
});
