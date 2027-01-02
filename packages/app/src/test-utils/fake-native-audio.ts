import { Buffer } from "buffer";
import type { AudioCaptureModule } from "@/audio/audio-capture-module";
import type { NativeAudioEngineDeps } from "@/audio/native-audio-engine";

type Listener<T> = (event: T) => void;

interface Subscription {
  remove(): void;
}

interface OperationGate {
  wait(): Promise<void>;
  nextBegins(): Promise<void>;
  release(): void;
}

function createOperationGate(operation: string): OperationGate {
  const pending: Array<() => void> = [];
  const began: Array<() => void> = [];

  return {
    wait(): Promise<void> {
      began.shift()?.();
      return new Promise<void>((resolve) => {
        pending.push(resolve);
      });
    },
    nextBegins(): Promise<void> {
      return new Promise<void>((resolve) => {
        began.push(resolve);
      });
    },
    release(): void {
      const next = pending.shift();
      if (!next) {
        throw new Error(`No ${operation} is waiting to be released`);
      }
      next();
    },
  };
}

function subscribe<T>(set: Set<Listener<T>>, listener: Listener<T>): Subscription {
  set.add(listener);
  return {
    remove: () => {
      set.delete(listener);
    },
  };
}

export class CaptureError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface FakeAudioCaptureOptions {
  permission?: "granted" | "denied" | "undetermined";
  permissionAfterRequest?: "granted" | "denied";
  startError?: CaptureError;
  holdStart?: boolean;
  holdStop?: boolean;
}

/**
 * In-memory `@react-native-gpui/audio-capture` matching the Rust module's surface and semantics
 * (permission states, idempotent start/stop, base64 PCM chunks, rejecting start, held gates).
 */
export function fakeAudioCapture({
  permission = "granted",
  permissionAfterRequest = "granted",
  startError,
  holdStart = false,
  holdStop = false,
}: FakeAudioCaptureOptions = {}) {
  const listeners = {
    data: new Set<Listener<{ data: string }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    error: new Set<Listener<{ code: string; message: string }>>(),
  };
  const log: string[] = [];
  let capturing = false;
  const startGate = createOperationGate("start");
  const stopGate = createOperationGate("stop");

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
        await startGate.wait();
      }
      if (startError) {
        throw startError;
      }
      capturing = true;
      log.push("start:end");
    },
    async stop() {
      log.push("stop:begin");
      if (holdStop) {
        await stopGate.wait();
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
    nextStartBegins: () => startGate.nextBegins(),
    /** Settles when the module next begins closing the device. */
    nextStopBegins: () => stopGate.nextBegins(),
    finishStart: () => startGate.release(),
    finishStop: () => stopGate.release(),
    emitChunk: (pcm: Uint8Array) => {
      const data = Buffer.from(pcm).toString("base64");
      for (const listener of listeners.data) {
        listener({ data });
      }
    },
    emitVolume: (level: number) => {
      for (const listener of listeners.volume) {
        listener({ data: level });
      }
    },
    emitFailure: (code: string) => {
      for (const listener of listeners.error) {
        listener({ code, message: code });
      }
    },
  };
}

interface TwoWayAudioEvents {
  onMicrophoneData: { data: Uint8Array };
  onInputVolumeLevelData: { data: number };
  onAudioInterruption: { data: string };
}

export interface FakeTwoWayAudioOptions {
  captureAvailable?: boolean;
  permissionRequestError?: Error;
  holdStart?: boolean;
  holdStop?: boolean;
}

/**
 * In-memory `@getpaseo/expo-two-way-audio` matching its iOS and Android modules:
 * one native engine per app, `initialize()` reuses it, `tearDown()` frees it, and
 * `startRecording()` / `startDictation()` return false while no engine exists.
 * Session handling follows iOS: recording activates the OS audio session, stopping drains
 * in-flight audio (unless aborted via `signal`) without deactivating the session, and
 * `releaseAudioSession()` deactivates it only while nothing is recording.
 */
export function fakeTwoWayAudio({
  captureAvailable = true,
  permissionRequestError,
  holdStart = false,
  holdStop = false,
}: FakeTwoWayAudioOptions = {}) {
  let engine: { recording: boolean; sessionActive: boolean } | null = null;
  const calls = { initialize: 0, tearDown: 0 };
  const log: string[] = [];
  const dictationDeviceIds: Array<string | null | undefined> = [];
  const startGate = createOperationGate("start");
  const stopGate = createOperationGate("stop");
  const listeners: { [K in keyof TwoWayAudioEvents]: Set<Listener<TwoWayAudioEvents[K]>> } = {
    onMicrophoneData: new Set(),
    onInputVolumeLevelData: new Set(),
    onAudioInterruption: new Set(),
  };

  function addExpoTwoWayAudioEventListener<K extends keyof TwoWayAudioEvents>(
    event: K,
    listener: Listener<TwoWayAudioEvents[K]>,
  ): Subscription {
    if (!Object.hasOwn(listeners, event)) {
      throw new Error(`Unsupported two-way audio event: ${String(event)}`);
    }
    return subscribe(listeners[event], listener);
  }

  function completeStart(): boolean {
    if (!engine) {
      return false;
    }
    engine.recording = true;
    engine.sessionActive = true;
    log.push("start:end");
    return true;
  }

  function completeStop(): void {
    if (!engine) {
      return;
    }
    engine.recording = false;
    log.push("stop");
  }

  const native: NativeAudioEngineDeps["native"] = {
    async initialize() {
      calls.initialize += 1;
      engine ??= { recording: false, sessionActive: false };
      return true;
    },
    tearDown() {
      calls.tearDown += 1;
      engine = null;
    },
    startRecording() {
      if (!engine) {
        return false;
      }
      log.push("start:begin");
      if (holdStart) {
        return startGate.wait().then(completeStart);
      }
      return completeStart();
    },
    startDictation(inputDeviceId?: string | null) {
      if (!engine || !captureAvailable) {
        return false;
      }
      dictationDeviceIds.push(inputDeviceId);
      log.push("start:begin");
      if (holdStart) {
        return startGate.wait().then(() => (captureAvailable ? completeStart() : false));
      }
      return completeStart();
    },
    stopRecording(options?: { signal?: AbortSignal }): Promise<void> {
      if (!engine) {
        return Promise.resolve();
      }
      const signal = options?.signal;
      if (signal?.aborted) {
        log.push("stop:begin");
        completeStop();
        return Promise.resolve();
      }
      log.push("stop:begin");
      if (!holdStop) {
        completeStop();
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          signal?.removeEventListener("abort", finish);
          completeStop();
          resolve();
        };
        signal?.addEventListener("abort", finish, { once: true });
        void stopGate.wait().then(finish);
      });
    },
    releaseAudioSession() {
      if (engine && !engine.recording) {
        engine.sessionActive = false;
      }
    },
    playPCMData() {},
    resumePlayback() {},
    stopPlayback() {},
    async getMicrophonePermissionsAsync() {
      return { granted: !permissionRequestError };
    },
    async requestMicrophonePermissionsAsync() {
      if (permissionRequestError) {
        throw permissionRequestError;
      }
      return { granted: true };
    },
    addExpoTwoWayAudioEventListener,
  };

  return {
    native,
    calls,
    log,
    dictationDeviceIds,
    hasEngine: () => engine !== null,
    isRecording: () => engine?.recording ?? false,
    sessionActive: () => engine?.sessionActive ?? false,
    listenerCount: () =>
      listeners.onMicrophoneData.size +
      listeners.onInputVolumeLevelData.size +
      listeners.onAudioInterruption.size,
    /** Settles when the native module next begins opening the device. */
    nextStartBegins: () => startGate.nextBegins(),
    /** Settles when the native module next begins closing the device. */
    nextStopBegins: () => stopGate.nextBegins(),
    finishStart: () => startGate.release(),
    finishStop: () => stopGate.release(),
    emitChunk: (pcm: Uint8Array) => {
      for (const listener of listeners.onMicrophoneData) {
        listener({ data: pcm });
      }
    },
    emitVolume: (level: number) => {
      for (const listener of listeners.onInputVolumeLevelData) {
        listener({ data: level });
      }
    },
    emitInterruption: (data: string) => {
      for (const listener of listeners.onAudioInterruption) {
        listener({ data });
      }
    },
  };
}
