import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildPcm16Wav } from "@/test-utils/pcm16-wav";
import { installSyntheticMicrophone } from "@/test-utils/synthetic-microphone";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { createDictationAudioSource } from "./audio-source.web";

describe("createDictationAudioSource (web)", () => {
  it("emits raw Uint8Array PCM16 segments and isolates generations, discard-during-stop, and track.ended", async () => {
    const mic = installSyntheticMicrophone();
    const segments: Uint8Array[] = [];
    const volumes: number[] = [];
    const onInterruption = vi.fn();

    const source = createDictationAudioSource({
      onPcmSegment: (pcm16) => segments.push(pcm16),
      onVolumeChange: (level) => volumes.push(level),
      onInterruption,
    });

    await source.start();
    mic.deliverPcmFrame();
    expect(source.getVolume()).toBeGreaterThan(0);
    await source.stop();
    expect(source.getVolume()).toBe(0);
    expect(volumes.at(-1)).toBe(0);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(segments[0].byteLength).toBeGreaterThan(0);

    // Discard during in-flight non-discard stop drops buffered PCM.
    segments.length = 0;
    await source.start();
    mic.deliverPcmFrame();
    const heldClose = mic.holdNextClose();
    const stopA = source.stop();
    await heldClose.started;
    await source.stop({ discard: true });
    heldClose.release();
    await Promise.all([heldClose.settled, stopA]);
    expect(segments).toEqual([]);

    // Recording A's late close does not leak PCM into Recording B.
    await source.start();
    mic.deliverPcmFrame();
    const closeA = mic.holdNextClose();
    const stopOld = source.stop();
    await closeA.started;
    await source.start();
    closeA.release();
    await Promise.all([closeA.settled, stopOld]);
    expect(segments).toEqual([]);

    // Unexpected track end discards buffered PCM, resets volume, and invokes onInterruption once.
    mic.deliverPcmFrame();
    expect(source.getVolume()).toBeGreaterThan(0);
    mic.endLatestTrack();
    mic.endLatestTrack();
    expect(source.getVolume()).toBe(0);
    expect(onInterruption).toHaveBeenCalledTimes(1);
    expect(segments).toEqual([]);
    await source.destroy();
  });

  it("cancels pending getUserMedia() on non-discard stop() and releases late-resolved tracks", async () => {
    const mic = installSyntheticMicrophone();
    const permission = mic.holdNextPermission();
    const source = createDictationAudioSource({ onPcmSegment: () => {} });
    const startPromise = source.start();

    await source.stop();

    const [track] = permission.stream.getAudioTracks();
    expect(track.readyState).toBe("live");
    permission.release();

    await expect(startPromise).rejects.toThrow(AttemptCancelledError);
    expect(track.readyState).toBe("ended");
    await source.destroy();
  });

  it("cleans up prior stream and AudioContext when start() is called while already active", async () => {
    const mic = installSyntheticMicrophone();
    const source = createDictationAudioSource({ onPcmSegment: () => {} });

    await source.start();
    const [firstTrack] = mic.openedStreams[0].getAudioTracks();
    const firstContext = mic.openedContexts[0];
    expect(firstTrack.readyState).toBe("live");
    await source.start();
    expect([firstTrack.readyState, firstContext.state]).toEqual(["ended", "closed"]);
    expect(mic.openedStreams[1].getAudioTracks()[0].readyState).toBe("live");
    await source.destroy();
    expect(mic.openedStreams[1].getAudioTracks()[0].readyState).toBe("ended");
  });

  it("disconnects partial PCM nodes before MediaRecorder fallback and cleans up if setup throws", async () => {
    const mic = installSyntheticMicrophone();
    const proto = Object.getPrototypeOf(
      window.AudioContext.prototype,
    ) as typeof AudioContext.prototype;
    const origCreateScriptProcessor = proto.createScriptProcessor;
    const origCreateMediaStreamSource = proto.createMediaStreamSource;
    const OriginalMediaRecorder = window.MediaRecorder;
    let disconnectedPartialSource = false;

    proto.createMediaStreamSource = function (stream) {
      const node = origCreateMediaStreamSource.call(this, stream);
      const origDisconnect = node.disconnect.bind(node);
      node.disconnect = ((...args: Parameters<AudioNode["disconnect"]>) => {
        disconnectedPartialSource = true;
        return origDisconnect(...args);
      }) as AudioNode["disconnect"];
      return node;
    };
    proto.createScriptProcessor = () => {
      throw new Error("ScriptProcessor unavailable");
    };

    const wavBytes = buildPcm16Wav({ sampleRate: 16000, samples: [1000, -1000, 2000, -2000] });
    window.MediaRecorder = class FakeMediaRecorder extends EventTarget {
      mimeType = "audio/wav";
      state: RecordingState = "inactive";
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob([wavBytes], { type: "audio/wav" }) } as BlobEvent);
        this.dispatchEvent(new Event("stop"));
      }
    } as unknown as typeof MediaRecorder;

    onTestFinished(() => {
      proto.createScriptProcessor = origCreateScriptProcessor;
      proto.createMediaStreamSource = origCreateMediaStreamSource;
      window.MediaRecorder = OriginalMediaRecorder;
    });

    const segments: Uint8Array[] = [];
    const source = createDictationAudioSource({ onPcmSegment: (pcm16) => segments.push(pcm16) });

    await source.start();
    expect(disconnectedPartialSource).toBe(true);
    await source.stop();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(segments[0].byteLength).toBe(8);

    window.MediaRecorder = class FailingMediaRecorder extends EventTarget {
      start() {
        throw new Error("Recorder start failed");
      }
    } as unknown as typeof MediaRecorder;

    await expect(source.start()).rejects.toThrow("Recorder start failed");
    expect(source.getVolume()).toBe(0);
    expect(mic.openedStreams.at(-1)!.getAudioTracks()[0].readyState).toBe("ended");
    expect(mic.openedContexts.at(-1)!.state).toBe("closed");

    proto.createScriptProcessor = origCreateScriptProcessor;
    await source.start();
    await source.stop();
    await source.destroy();
  });
});
