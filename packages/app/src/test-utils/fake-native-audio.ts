import type { AudioCaptureModule } from "@/audio/audio-capture-module";
import type { NativeAudioEngineDeps } from "@/audio/native-audio-engine";

type Listener<T> = (event: T) => void;

export class FakeCaptureError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// In-memory stand-in for `@getpaseo/expo-two-way-audio`, matching its iOS and Android modules:
// one native engine per app, `initialize()` reuses it, `tearDown()` frees it, and
// `toggleRecording(true)` / `startDictation()` return false while no engine exists.
// Session handling follows iOS: recording activates the OS audio session, stopping does not
// deactivate it, and `releaseAudioSession()` deactivates it only while nothing is recording.
export function fakeTwoWayAudio({
  captureAvailable = true,
  permissionRequestError,
}: { captureAvailable?: boolean; permissionRequestError?: Error } = {}) {
  const listeners = {
    mic: new Set<Listener<{ data: Uint8Array }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    interruption: new Set<Listener<{ data: string }>>(),
  };
  let engine: { recording: boolean; sessionActive: boolean } | null = null;
  const calls = { initialize: 0, tearDown: 0 };
  const tearDownWaiters: Array<() => void> = [];

  const native: NativeAudioEngineDeps["native"] = {
    async initialize() {
      calls.initialize += 1;
      engine ??= { recording: false, sessionActive: false };
      return true;
    },
    tearDown() {
      calls.tearDown += 1;
      engine = null;
      const waiters = tearDownWaiters.splice(0, tearDownWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    },
    toggleRecording(value: boolean) {
      if (!engine) return false;
      engine.recording = value;
      if (value) engine.sessionActive = true;
      return value;
    },
    startDictation() {
      if (!engine || !captureAvailable) return false;
      engine.recording = true;
      engine.sessionActive = true;
      return true;
    },
    releaseAudioSession() {
      if (engine && !engine.recording) engine.sessionActive = false;
    },
    playPCMData() {},
    resumePlayback() {},
    stopPlayback() {},
    async getMicrophonePermissionsAsync() {
      return { granted: !permissionRequestError };
    },
    async requestMicrophonePermissionsAsync() {
      if (permissionRequestError) throw permissionRequestError;
      return { granted: true };
    },
    addExpoTwoWayAudioEventListener(event: string, listener: unknown) {
      let set: Set<unknown>;
      if (event === "onMicrophoneData") {
        set = listeners.mic;
      } else if (event === "onInputVolumeLevelData") {
        set = listeners.volume;
      } else {
        set = listeners.interruption;
      }
      set.add(listener);
      return { remove: () => void set.delete(listener) };
    },
  };

  return {
    native,
    calls,
    hasEngine: () => engine !== null,
    isRecording: () => engine?.recording ?? false,
    sessionActive: () => engine?.sessionActive ?? false,
    listenerCount: () => listeners.mic.size + listeners.volume.size + listeners.interruption.size,
    nextTearDown: () => new Promise<void>((resolve) => tearDownWaiters.push(resolve)),
    emitMic: (data: Uint8Array) => listeners.mic.forEach((l) => l({ data })),
    emitVolume: (data: number) => listeners.volume.forEach((l) => l({ data })),
    emitInterruption: (data: string) => listeners.interruption.forEach((l) => l({ data })),
  };
}

// In-memory `@react-native-gpui/audio-capture`: the same surface and semantics as the Rust module
// (permission states, idempotent start/stop, base64 PCM chunks, a rejecting start).
export function fakeAudioCapture({
  permission = "granted",
  permissionAfterRequest = "granted",
  startError,
  holdStart = false,
  holdStop = false,
}: {
  permission?: "granted" | "denied" | "undetermined";
  permissionAfterRequest?: "granted" | "denied";
  startError?: FakeCaptureError;
  holdStart?: boolean;
  holdStop?: boolean;
} = {}) {
  const listeners = {
    data: new Set<Listener<{ data: string }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    error: new Set<Listener<{ code: string; message: string }>>(),
  };
  const log: string[] = [];
  let capturing = false;
  // Each held start or stop waits on its own gate; the test opens them in the order it chooses.
  const pendingStarts: Array<() => void> = [];
  const pendingStops: Array<() => void> = [];
  const startBegan: Array<() => void> = [];
  const stopBegan: Array<() => void> = [];

  function subscribe<T>(set: Set<Listener<T>>, listener: Listener<T>) {
    set.add(listener);
    return { remove: () => void set.delete(listener) };
  }

  function releaseNext(pending: Array<() => void>, operation: string) {
    const release = pending.shift();
    if (!release) throw new Error(`No ${operation} is waiting to be released`);
    release();
  }

  function hold(pending: Array<() => void>, began: Array<() => void>) {
    began.shift()?.();
    return new Promise<void>((resolve) => pending.push(resolve));
  }

  const module: AudioCaptureModule = {
    async getPermission() {
      return permission;
    },
    async requestPermission() {
      permission = permissionAfterRequest;
      log.push("requestPermission");
      return permission;
    },
    async start() {
      log.push("start:begin");
      if (holdStart) {
        await hold(pendingStarts, startBegan);
      }
      if (startError) throw startError;
      capturing = true;
      log.push("start:end");
    },
    async stop() {
      log.push("stop:begin");
      if (holdStop) {
        await hold(pendingStops, stopBegan);
      }
      capturing = false;
      log.push("stop");
    },
    onMicrophoneData: (listener) => subscribe(listeners.data, listener),
    onInputVolumeLevelData: (listener) => subscribe(listeners.volume, listener),
    onCaptureError: (listener) => subscribe(listeners.error, listener),
  };

  return {
    module,
    log,
    isCapturing: () => capturing,
    listenerCount: () => listeners.data.size + listeners.volume.size + listeners.error.size,
    /** Settles when the module next begins opening the device. */
    nextStartBegins: () => new Promise<void>((resolve) => startBegan.push(resolve)),
    /** Settles when the module next begins closing the device. */
    nextStopBegins: () => new Promise<void>((resolve) => stopBegan.push(resolve)),
    finishStart: () => releaseNext(pendingStarts, "start"),
    finishStop: () => releaseNext(pendingStops, "stop"),
    emitChunk: (pcm: Uint8Array) =>
      listeners.data.forEach((l) => l({ data: Buffer.from(pcm).toString("base64") })),
    emitVolume: (level: number) => listeners.volume.forEach((l) => l({ data: level })),
    emitFailure: (code: string) => listeners.error.forEach((l) => l({ code, message: code })),
  };
}
