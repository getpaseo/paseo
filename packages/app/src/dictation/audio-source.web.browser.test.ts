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
        queueMicrotask(() => this.dispatchEvent(new Event("start")));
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
    const captureEvents: string[] = [];
    const source = createDictationAudioSource({
      onPcmSegment: (pcm16) => segments.push(pcm16),
      onCaptureLive: () => {
        captureEvents.push("live");
        const [track] = mic.openedStreams[0].getAudioTracks();
        return () => captureEvents.push(`closing: microphone ${track.readyState}`);
      },
    });

    await source.start();
    expect(disconnectedPartialSource).toBe(true);
    expect(captureEvents).toEqual(["live"]);
    await source.stop();
    expect(captureEvents).toEqual(["live", "closing: microphone live"]);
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

  it("drains already-queued onaudioprocess callbacks during non-discard stop() and drops them on discard or Recording B start()", async () => {
    const mic = installSyntheticMicrophone();
    const segments: Uint8Array[] = [];
    const volumes: number[] = [];

    const source = createDictationAudioSource({
      onPcmSegment: (pcm16) => segments.push(pcm16),
      onVolumeChange: (level) => volumes.push(level),
    });

    // Positive control: queued onaudioprocess callback arriving while AudioContext.close() is
    // pending drains into onPcmSegment, while volume telemetry remains suppressed at 0.
    await source.start();
    const drainClose = mic.holdNextClose();
    const stopPromise = source.stop();
    await drainClose.started;

    expect(mic.hasAudioProcessHandler(0)).toBe(true);
    expect(source.getVolume()).toBe(0);
    mic.deliverPcmFrame({ processorIndex: 0, fill: 0.5 });
    expect(source.getVolume()).toBe(0);
    expect(volumes.at(-1) ?? 0).toBe(0);

    drainClose.release();
    await Promise.all([drainClose.settled, stopPromise]);
    expect(mic.hasAudioProcessHandler(0)).toBe(false);
    expect(segments).toHaveLength(1);
    expect(segments[0].byteLength).toBeGreaterThan(0);

    // Discard control: stop({ discard: true }) detaches onaudioprocess immediately and drops audio.
    segments.length = 0;
    await source.start();
    const discardClose = mic.holdNextClose();
    const discardStop = source.stop({ discard: true });
    await discardClose.started;
    expect(mic.hasAudioProcessHandler(1)).toBe(false);
    discardClose.release();
    await Promise.all([discardClose.settled, discardStop]);
    expect(segments).toEqual([]);

    // Mid-drain discard control: calling stop({ discard: true }) while non-discard stop is held
    // drops any queued onaudioprocess frames from that session immediately.
    await source.start();
    const midDiscardClose = mic.holdNextClose();
    const midStopA = source.stop();
    await midDiscardClose.started;
    await source.stop({ discard: true });
    if (mic.hasAudioProcessHandler(2)) {
      mic.deliverPcmFrame({ processorIndex: 2, fill: 0.5 });
    }
    midDiscardClose.release();
    await Promise.all([midDiscardClose.settled, midStopA]);
    expect(segments).toEqual([]);

    // Recording B control: starting Recording B while Recording A's close() is held suppresses
    // any late queued onaudioprocess callback on Recording A's processor.
    await source.start();
    const closeA = mic.holdNextClose();
    const stopA = source.stop();
    await closeA.started;

    await source.start();
    if (mic.hasAudioProcessHandler(3)) {
      mic.deliverPcmFrame({ processorIndex: 3, fill: 0.75 });
    }
    closeA.release();
    await Promise.all([closeA.settled, stopA]);
    expect(segments).toEqual([]);

    await source.destroy();
  });

  it("goes live on the first captured sample and ends live between detaching the intake and closing the microphone", async () => {
    const mic = installSyntheticMicrophone();
    const events: string[] = [];
    const source = createDictationAudioSource({
      onPcmSegment: () => {},
      onInterruption: () => events.push("interrupted"),
      onCaptureLive: () => {
        events.push("live");
        return () => {
          const microphone = mic.openedStreams.at(-1)!.getAudioTracks()[0].readyState;
          const intake = mic.isIntakeConnected() ? "connected" : "detached";
          events.push(`closing: intake ${intake}, microphone ${microphone}`);
        };
      },
    });
    const startLive = async () => {
      await source.start();
      events.length = 0;
      // The render clock drives the callback, so silence arrives before the device delivers.
      mic.deliverPcmFrame({ fill: 0 });
      expect(events).toEqual([]);
      mic.deliverPcmFrame();
      mic.deliverPcmFrame();
    };
    const closing = "closing: intake detached, microphone live";

    for (const discard of [false, true]) {
      await startLive();
      await source.stop({ discard });
      expect(events).toEqual(["live", closing]);
    }

    await startLive();
    mic.endLatestTrack();
    expect(events).toEqual(["live", closing, "interrupted"]);

    await startLive();
    const replacement = mic.holdNextPermission();
    const [firstTrack] = mic.openedStreams.at(-2)!.getAudioTracks();
    const restarting = source.start();
    expect(events).toHaveLength(2);
    replacement.release();
    await restarting;
    expect(firstTrack.readyState).toBe("ended");

    await startLive();
    await source.destroy();
    expect(events).toEqual(["live", closing]);
  });

  it("never goes live when stopped before the microphone opens", async () => {
    const mic = installSyntheticMicrophone();
    const onCaptureLive = vi.fn();
    const source = createDictationAudioSource({ onPcmSegment: () => {}, onCaptureLive });
    const permission = mic.holdNextPermission();
    const starting = source.start();
    await source.stop();
    permission.release();
    await expect(starting).rejects.toThrow(AttemptCancelledError);
    await source.destroy();
    expect(onCaptureLive).not.toHaveBeenCalled();
  });
});
