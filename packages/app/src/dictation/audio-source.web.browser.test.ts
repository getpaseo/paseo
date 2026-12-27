import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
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

  it("fires onCaptureLive on first audio buffer (including silent mics) and awaits async unmute before track.stop() on every exit path", async () => {
    const mic = installSyntheticMicrophone();
    const events: string[] = [];
    const segments: Uint8Array[] = [];
    let nextUnmute = createDeferred<void>();
    let liveCount = 0;

    const source = createDictationAudioSource({
      onPcmSegment: (pcm16) => segments.push(pcm16),
      onCaptureLive: () => {
        liveCount += 1;
        events.push(`live:${liveCount}`);
        const gate = nextUnmute;
        return async () => {
          events.push(`unmute:start:${liveCount}`);
          await gate.promise;
          events.push(`unmute:done:${liveCount}`);
        };
      },
    });

    // Stopped before first buffer -> never fires onCaptureLive.
    await source.start();
    expect(liveCount).toBe(0);
    await source.stop();
    expect(liveCount).toBe(0);
    expect(events).toEqual([]);

    // Confirm (non-discard stop): silent frame (fill: 0) still marks capture live;
    // unmute must settle strictly BEFORE track.stop().
    nextUnmute = createDeferred<void>();
    await source.start();
    const confirmTrack = mic.openedStreams.at(-1)!.getAudioTracks()[0];
    const origConfirmStop = confirmTrack.stop.bind(confirmTrack);
    confirmTrack.stop = () => {
      events.push("track:stop:1");
      origConfirmStop();
    };
    mic.deliverPcmFrame({ fill: 0 });
    expect(liveCount).toBe(1);
    expect(events).toEqual(["live:1"]);

    const confirmPromise = source.stop();
    expect(events).toEqual(["live:1", "unmute:start:1"]);
    expect(confirmTrack.readyState).toBe("live");
    await Promise.resolve();
    expect(confirmTrack.readyState).toBe("live");

    nextUnmute.resolve();
    await confirmPromise;
    expect(confirmTrack.readyState).toBe("ended");
    expect(events).toEqual(["live:1", "unmute:start:1", "unmute:done:1", "track:stop:1"]);

    // Cancel (discard stop): detaches onaudioprocess before awaiting unmute, then stops track.
    events.length = 0;
    segments.length = 0;
    nextUnmute = createDeferred<void>();
    await source.start();
    const cancelTrack = mic.openedStreams.at(-1)!.getAudioTracks()[0];
    const origCancelStop = cancelTrack.stop.bind(cancelTrack);
    cancelTrack.stop = () => {
      events.push("track:stop:2");
      origCancelStop();
    };
    mic.deliverPcmFrame({ fill: 0.25 });
    const cancelPromise = source.stop({ discard: true });
    expect(mic.hasAudioProcessHandler()).toBe(false);
    expect(cancelTrack.readyState).toBe("live");
    nextUnmute.resolve();
    await cancelPromise;
    expect(cancelTrack.readyState).toBe("ended");
    expect(segments).toEqual([]);
    expect(events).toEqual(["live:2", "unmute:start:2", "unmute:done:2", "track:stop:2"]);

    // Re-entrant start while live awaits prior unmute before stopping prior track.
    events.length = 0;
    nextUnmute = createDeferred<void>();
    await source.start();
    const reentrantTrack = mic.openedStreams.at(-1)!.getAudioTracks()[0];
    const origReentrantStop = reentrantTrack.stop.bind(reentrantTrack);
    reentrantTrack.stop = () => {
      events.push("track:stop:3");
      origReentrantStop();
    };
    mic.deliverPcmFrame({ fill: 0.25 });
    const restartPromise = source.start();
    expect(reentrantTrack.readyState).toBe("live");
    expect(events).toEqual(["live:3", "unmute:start:3"]);
    nextUnmute.resolve();
    await restartPromise;
    expect(reentrantTrack.readyState).toBe("ended");
    expect(events).toEqual(["live:3", "unmute:start:3", "unmute:done:3", "track:stop:3"]);

    // Destroy awaits unmute before stopping track.
    events.length = 0;
    nextUnmute = createDeferred<void>();
    const destroyTrack = mic.openedStreams.at(-1)!.getAudioTracks()[0];
    const origDestroyStop = destroyTrack.stop.bind(destroyTrack);
    destroyTrack.stop = () => {
      events.push("track:stop:4");
      origDestroyStop();
    };
    mic.deliverPcmFrame({ fill: 0.25 });
    const destroyPromise = source.destroy();
    expect(destroyTrack.readyState).toBe("live");
    nextUnmute.resolve();
    await destroyPromise;
    expect(destroyTrack.readyState).toBe("ended");
    expect(events).toEqual(["live:4", "unmute:start:4", "unmute:done:4", "track:stop:4"]);
  });

  it("registers MediaRecorder start listener before recorder.start() and awaits unmute before track.stop()", async () => {
    const mic = installSyntheticMicrophone();
    const proto = Object.getPrototypeOf(
      window.AudioContext.prototype,
    ) as typeof AudioContext.prototype;
    const origCreateScriptProcessor = proto.createScriptProcessor;
    const OriginalMediaRecorder = window.MediaRecorder;
    proto.createScriptProcessor = () => {
      throw new Error("ScriptProcessor unavailable");
    };

    const events: string[] = [];
    let dispatchStartMode: "sync" | "async" = "sync";
    const pendingAsyncStarts: Array<() => void> = [];
    const wavBytes = buildPcm16Wav({ sampleRate: 16000, samples: [500, -500] });

    window.MediaRecorder = class OrderedMediaRecorder extends EventTarget {
      mimeType = "audio/wav";
      state: RecordingState = "inactive";
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      start() {
        this.state = "recording";
        events.push("recorder:start");
        if (dispatchStartMode === "sync") {
          this.dispatchEvent(new Event("start"));
        } else {
          pendingAsyncStarts.push(() => this.dispatchEvent(new Event("start")));
        }
      }
      stop() {
        events.push("recorder:stop");
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob([wavBytes], { type: "audio/wav" }) } as BlobEvent);
        this.dispatchEvent(new Event("stop"));
      }
    } as unknown as typeof MediaRecorder;

    onTestFinished(() => {
      proto.createScriptProcessor = origCreateScriptProcessor;
      window.MediaRecorder = OriginalMediaRecorder;
    });

    let unmuteGate = createDeferred<void>();
    const source = createDictationAudioSource({
      onPcmSegment: () => {},
      onCaptureLive: () => {
        events.push("live");
        const gate = unmuteGate;
        return async () => {
          events.push("unmute:start");
          await gate.promise;
          events.push("unmute:done");
        };
      },
    });

    // Sync "start" event inside recorder.start() is never missed.
    dispatchStartMode = "sync";
    await source.start();
    const syncTrack = mic.openedStreams.at(-1)!.getAudioTracks()[0];
    const origSyncStop = syncTrack.stop.bind(syncTrack);
    syncTrack.stop = () => {
      events.push("track:stop");
      origSyncStop();
    };
    expect(events).toEqual(["recorder:start", "live"]);

    const stopSync = source.stop();
    expect(events).toEqual(["recorder:start", "live", "recorder:stop", "unmute:start"]);
    expect(syncTrack.readyState).toBe("live");
    unmuteGate.resolve();
    await stopSync;
    expect(events).toEqual([
      "recorder:start",
      "live",
      "recorder:stop",
      "unmute:start",
      "unmute:done",
      "track:stop",
    ]);

    // Async "start" event arriving after stop() does not trigger onCaptureLive.
    events.length = 0;
    dispatchStartMode = "async";
    unmuteGate = createDeferred<void>();
    await source.start();
    expect(events).toEqual(["recorder:start"]);
    await source.stop({ discard: true });
    pendingAsyncStarts.at(-1)?.();
    expect(events).toEqual(["recorder:start", "recorder:stop"]);
    await source.destroy();
  });
});
