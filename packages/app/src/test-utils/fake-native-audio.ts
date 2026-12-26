import type { ExpoTwoWayAudioEventMap } from "@getpaseo/expo-two-way-audio";
import { Buffer } from "buffer";
import type { AudioCaptureModule } from "@/audio/audio-capture-module";
import {
  adaptExpoTwoWayAudio,
  type ExpoTwoWayAudioNativeModule,
  type NativeAudioEngineDeps,
} from "@/audio/native-audio-engine";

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

export interface FakeTwoWayAudioOptions {
  captureAvailable?: boolean;
  permissionRequestError?: Error;
  holdStart?: boolean;
  holdStop?: boolean;
  /** Queue a microphone frame and `onRecordingChange(false)` asynchronously after synchronous stop. */
  queuedStopFrame?: Uint8Array;
  /** Omit `onRecordingChange(false)` on synchronous stop so abort/destroy handling can be tested. */
  withholdStopAck?: boolean;
}

/**
 * In-memory `@getpaseo/expo-two-way-audio` matching its iOS and Android modules:
 * one native engine per app, `initialize()` reuses it, `tearDown()` frees it, and
 * `toggleRecording(true)` / `startDictation()` return false while no engine exists.
 * Session handling follows iOS: recording activates the OS audio session, stopping does not
 * deactivate it, and `releaseAudioSession()` deactivates it only while nothing is recording.
 */
export function fakeTwoWayAudio({
  captureAvailable = true,
  permissionRequestError,
  holdStart = false,
  holdStop = false,
  queuedStopFrame,
  withholdStopAck = false,
}: FakeTwoWayAudioOptions = {}) {
  let engine: { recording: boolean; sessionActive: boolean } | null = null;
  const calls = { initialize: 0, tearDown: 0 };
  const log: string[] = [];
  const startGate = createOperationGate("start");
  const stopGate = createOperationGate("stop");
  const listeners: {
    [K in keyof ExpoTwoWayAudioEventMap]: Set<Listener<ExpoTwoWayAudioEventMap[K]>>;
  } = {
    onMicrophoneData: new Set(),
    onInputVolumeLevelData: new Set(),
    onOutputVolumeLevelData: new Set(),
    onAudioInterruption: new Set(),
    onRecordingChange: new Set(),
  };

  function addExpoTwoWayAudioEventListener<K extends keyof ExpoTwoWayAudioEventMap>(
    event: K,
    listener: Listener<ExpoTwoWayAudioEventMap[K]>,
  ): Subscription {
    if (!Object.hasOwn(listeners, event)) {
      throw new Error(`Unsupported two-way audio event: ${String(event)}`);
    }
    return subscribe(listeners[event], listener);
  }

  function emitRecordingChange(recording: boolean): void {
    for (const listener of listeners.onRecordingChange) {
      listener({ data: recording });
    }
  }

  function completeStart(): boolean {
    if (!engine) {
      return false;
    }
    engine.recording = true;
    engine.sessionActive = true;
    log.push("start:end");
    emitRecordingChange(true);
    return true;
  }

  function completeStop(): boolean {
    if (!engine) {
      return false;
    }
    engine.recording = false;
    log.push("stop");
    emitRecordingChange(false);
    return false;
  }

  const raw: ExpoTwoWayAudioNativeModule = {
    async initialize() {
      calls.initialize += 1;
      engine ??= { recording: false, sessionActive: false };
      return true;
    },
    tearDown() {
      calls.tearDown += 1;
      engine = null;
    },
    toggleRecording(value: boolean) {
      if (!engine) {
        return false;
      }
      if (value) {
        log.push("start:begin");
        return completeStart();
      }
      log.push("stop:begin");
      if (withholdStopAck) {
        return false;
      }
      if (queuedStopFrame) {
        setTimeout(() => {
          for (const listener of listeners.onMicrophoneData) {
            listener({ data: queuedStopFrame });
          }
          completeStop();
        }, 0);
        return false;
      }
      return completeStop();
    },
    startDictation() {
      if (!engine || !captureAvailable) {
        return false;
      }
      log.push("start:begin");
      return completeStart();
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

  const adapted = adaptExpoTwoWayAudio(raw);
  const native: NativeAudioEngineDeps["native"] = {
    ...adapted,
    startRecording() {
      if (!engine) {
        return false;
      }
      if (holdStart) {
        log.push("start:begin");
        return startGate.wait().then(completeStart);
      }
      return adapted.startRecording();
    },
    startDictation() {
      if (!engine || !captureAvailable) {
        return false;
      }
      if (holdStart) {
        log.push("start:begin");
        return startGate.wait().then(() => (captureAvailable ? completeStart() : false));
      }
      return adapted.startDictation();
    },
    async stopRecording(options) {
      if (holdStop) {
        log.push("stop:begin");
        await stopGate.wait();
        completeStop();
        return;
      }
      await adapted.stopRecording(options);
    },
  };

  return {
    native,
    calls,
    log,
    hasEngine: () => engine !== null,
    isRecording: () => engine?.recording ?? false,
    sessionActive: () => engine?.sessionActive ?? false,
    listenerCount: () =>
      listeners.onMicrophoneData.size +
      listeners.onInputVolumeLevelData.size +
      listeners.onAudioInterruption.size +
      listeners.onRecordingChange.size,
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
    emitRecordingChange,
  };
}
