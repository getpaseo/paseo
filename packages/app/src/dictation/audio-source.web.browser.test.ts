import { describe, expect, it, onTestFinished } from "vitest";
import { createDeferred, type Deferred } from "@/test-utils/deferred";
import { buildPcm16Wav } from "@/test-utils/pcm16-wav";
import { installSyntheticMicrophone } from "@/test-utils/synthetic-microphone";
import { createDictationAudioSource } from "./audio-source.web";

function createPcm16WavBlob(samples: number[], sampleRate = 16000): Blob {
  return new Blob([buildPcm16Wav({ sampleRate, samples })], { type: "audio/wav" });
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

  it("stops every track returned to a start that was destroyed while waiting for permission", async () => {
    const mic = installSyntheticMicrophone();
    const segments: Uint8Array[] = [];
    const permission = mic.holdNextGetUserMedia();

    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => segments.push(pcm),
    });

    const startPromise = source.start();
    await permission.started;

    await source.destroy();
    permission.release();
    await permission.settled;
    await startPromise;

    const returnedTracks = mic.getTracks();
    expect(returnedTracks.length).toBeGreaterThan(0);
    for (const track of returnedTracks) {
      expect(track.readyState).toBe("ended");
    }
    expect(segments).toEqual([]);
  });

  it("stops every track if browser audio setup throws after permission succeeds", async () => {
    const mic = installSyntheticMicrophone();
    mic.setFailCreateMediaStreamSource(true);

    const originalMediaRecorder = (window as Window & { MediaRecorder?: typeof MediaRecorder })
      .MediaRecorder;
    function ThrowingMediaRecorder() {
      throw new Error("Unsupported mimeType");
    }
    (window as Window & { MediaRecorder?: typeof MediaRecorder }).MediaRecorder =
      ThrowingMediaRecorder as unknown as typeof MediaRecorder;
    onTestFinished(() => {
      (window as Window & { MediaRecorder?: typeof MediaRecorder }).MediaRecorder =
        originalMediaRecorder;
    });

    const source = createDictationAudioSource({ onPcmSegment: () => {} });
    await expect(source.start()).rejects.toThrow("Unsupported mimeType");

    const returnedTracks = mic.getTracks();
    expect(returnedTracks.length).toBeGreaterThan(0);
    for (const track of returnedTracks) {
      expect(track.readyState).toBe("ended");
    }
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

  it("supports MediaRecorder fallback emitting raw Uint8Array WAV PCM and suppressing late errors", async () => {
    const mic = installSyntheticMicrophone();
    mic.setFailCreateMediaStreamSource(true);

    const originalMediaRecorder = (window as Window & { MediaRecorder?: typeof MediaRecorder })
      .MediaRecorder;
    const stopGateRef: { current: Deferred<void> | null; failOnStop: boolean } = {
      current: null,
      failOnStop: false,
    };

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
          if (stopGateRef.failOnStop) {
            this.dispatchEvent(new Event("error"));
            return;
          }
          const pcm = Array.from({ length: 400 }, () => 1234);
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
    const errors: Error[] = [];
    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => segments.push(pcm),
      onError: (err) => errors.push(err),
    });

    await source.start();
    await source.stop();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(segments[0].byteLength).toBe(800);

    // Discard during a successful held MediaRecorder stop suppresses decoded PCM without restart.
    segments.length = 0;
    stopGateRef.current = createDeferred<void>();
    stopGateRef.failOnStop = false;
    await source.start();
    const discardedStop = source.stop();
    await source.stop({ discard: true });
    stopGateRef.current.resolve();
    await discardedStop;
    expect(segments).toEqual([]);

    // Discard during a failing held MediaRecorder stop suppresses late errors during next start.
    segments.length = 0;
    stopGateRef.current = createDeferred<void>();
    stopGateRef.failOnStop = true;
    await source.start();
    const stopPromise = source.stop();
    await source.stop({ discard: true });
    await source.start();
    stopGateRef.current.resolve();
    await stopPromise;

    expect(segments).toEqual([]);
    expect(errors).toEqual([]);

    await source.stop({ discard: true });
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
