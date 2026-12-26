import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { buildPcm16Wav } from "@/test-utils/pcm16-wav";
import { installSyntheticMicrophone } from "@/test-utils/synthetic-microphone";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { createDictationAudioSource } from "./audio-source.web";

function installTrackedMicrophone(
  customGetUserMedia?: (cloneStream: () => MediaStream) => Promise<MediaStream>,
) {
  const fixtureContext = new AudioContext();
  const { stream } = fixtureContext.createMediaStreamDestination();
  const openedStreams: MediaStream[] = [];
  const openedContexts: AudioContext[] = [];
  const originalGetUserMedia = Object.getOwnPropertyDescriptor(
    navigator.mediaDevices,
    "getUserMedia",
  );
  const OriginalAudioContext = window.AudioContext;
  const cloneStream = () => {
    const cloned = stream.clone();
    openedStreams.push(cloned);
    return cloned;
  };

  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: () =>
      customGetUserMedia ? customGetUserMedia(cloneStream) : Promise.resolve(cloneStream()),
  });
  window.AudioContext = class TrackedAudioContext extends OriginalAudioContext {
    constructor(options?: AudioContextOptions) {
      super(options);
      openedContexts.push(this);
    }
  };

  onTestFinished(async () => {
    window.AudioContext = OriginalAudioContext;
    if (originalGetUserMedia) {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", originalGetUserMedia);
    } else {
      Reflect.deleteProperty(navigator.mediaDevices, "getUserMedia");
    }
    for (const opened of [...openedStreams, stream]) {
      for (const track of opened.getTracks()) track.stop();
    }
    await fixtureContext.close();
  });

  return { cloneStream, openedStreams, openedContexts };
}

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

    // Normal PCM capture + flush on non-discard stop.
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
    const pendingPermission = createDeferred<MediaStream>();
    const tracked = installTrackedMicrophone(() => pendingPermission.promise);
    const source = createDictationAudioSource({ onPcmSegment: () => {} });
    const startPromise = source.start();

    await source.stop();

    const lateStream = tracked.cloneStream();
    const [track] = lateStream.getAudioTracks();
    expect(track.readyState).toBe("live");
    pendingPermission.resolve(lateStream);

    await expect(startPromise).rejects.toThrow(AttemptCancelledError);
    expect(track.readyState).toBe("ended");
    await source.destroy();
  });

  it("cleans up prior stream and AudioContext when start() is called while already active", async () => {
    const tracked = installTrackedMicrophone();
    const source = createDictationAudioSource({ onPcmSegment: () => {} });

    await source.start();
    const firstTrack = tracked.openedStreams[0].getAudioTracks()[0];
    const firstContext = tracked.openedContexts[0];
    expect(firstTrack.readyState).toBe("live");

    await source.start();
    expect(firstTrack.readyState).toBe("ended");
    expect(firstContext.state).toBe("closed");
    expect(tracked.openedStreams[1].getAudioTracks()[0].readyState).toBe("live");

    await source.destroy();
    expect(tracked.openedStreams[1].getAudioTracks()[0].readyState).toBe("ended");
  });

  it("disconnects partial PCM nodes before MediaRecorder fallback and cleans up if setup throws", async () => {
    const tracked = installTrackedMicrophone();
    const origCreateScriptProcessor = AudioContext.prototype.createScriptProcessor;
    const origCreateMediaStreamSource = AudioContext.prototype.createMediaStreamSource;
    const OriginalMediaRecorder = window.MediaRecorder;
    let disconnectedPartialSource = false;

    AudioContext.prototype.createMediaStreamSource = function (stream) {
      const node = origCreateMediaStreamSource.call(this, stream);
      const origDisconnect = node.disconnect.bind(node);
      node.disconnect = ((...args: Parameters<AudioNode["disconnect"]>) => {
        disconnectedPartialSource = true;
        return origDisconnect(...args);
      }) as AudioNode["disconnect"];
      return node;
    };
    AudioContext.prototype.createScriptProcessor = () => {
      throw new Error("ScriptProcessor unavailable");
    };

    const wavBytes = buildPcm16Wav({ sampleRate: 16000, samples: [1000, -1000, 2000, -2000] });
    class FakeMediaRecorder extends EventTarget {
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
    }
    window.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;

    onTestFinished(() => {
      AudioContext.prototype.createScriptProcessor = origCreateScriptProcessor;
      AudioContext.prototype.createMediaStreamSource = origCreateMediaStreamSource;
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
    expect(tracked.openedStreams.at(-1)!.getAudioTracks()[0].readyState).toBe("ended");
    expect(tracked.openedContexts.at(-1)!.state).toBe("closed");

    AudioContext.prototype.createScriptProcessor = origCreateScriptProcessor;
    await source.start();
    await source.stop();
    await source.destroy();
  });
});
