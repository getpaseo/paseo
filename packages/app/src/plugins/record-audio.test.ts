import { expect, test } from "vitest";
import { Buffer } from "buffer";
import type { AudioCaptureModule } from "@/audio/audio-capture-module";
import type {
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
} from "@/audio/audio-engine-types";
import { createGpuiAudioEngine } from "@/audio/gpui-audio-engine";
import { createMicrophoneOwners, type MicrophoneOwners } from "@/audio/microphone-owners";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "@/audio/native-audio-engine";
import { createRecordAudio, type RecordAudioDeps } from "./record-audio";

type Listener = (event: { data: unknown }) => void;

// In-memory `@getpaseo/expo-two-way-audio`: one native engine and one native recorder per app,
// shared by every JS engine. Microphone data goes to every subscribed JS engine, and any
// engine's `stopRecording()` stops the one recorder.
function fakeTwoWayAudio({ permissionGranted = true }: { permissionGranted?: boolean } = {}) {
  let engine: { recording: boolean } | null = null;
  let stopHeld: Promise<void> | null = null;
  let refuseStart = false;
  const log: string[] = [];
  const listeners = new Map<string, Set<Listener>>();
  const native = {
    async initialize() {
      engine ??= { recording: false };
      return true;
    },
    tearDown() {
      log.push("tearDown");
      engine = null;
    },
    startRecording() {
      log.push("startRecording");
      if (!engine) return false;
      engine.recording = true;
      return true;
    },
    // Settles once the last frames have arrived, or at once when the stop is aborted.
    async stopRecording({ signal }: { signal?: AbortSignal } = {}) {
      if (stopHeld && !signal?.aborted) await stopHeld;
      log.push("stopRecording");
      if (engine) engine.recording = false;
    },
    startDictation() {
      log.push("startDictation");
      if (!engine || refuseStart) return false;
      engine.recording = true;
      return true;
    },
    releaseAudioSession() {},
    playPCMData() {},
    resumePlayback() {},
    stopPlayback() {},
    async getMicrophonePermissionsAsync() {
      return { granted: permissionGranted };
    },
    async requestMicrophonePermissionsAsync() {
      return { granted: permissionGranted };
    },
    addExpoTwoWayAudioEventListener(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set<Listener>();
      listeners.set(event, set);
      set.add(listener);
      return { remove: () => set.delete(listener) };
    },
  } as unknown as NativeAudioEngineDeps["native"];

  return {
    native,
    log,
    isRecording: () => engine?.recording ?? false,
    hasEngine: () => engine !== null,
    /** The native recorder delivering a chunk, as it does only while recording. */
    speak(bytes: number[]) {
      if (!engine?.recording) return;
      for (const listener of listeners.get("onMicrophoneData") ?? []) {
        listener({ data: Uint8Array.from(bytes) });
      }
    },
    interrupt() {
      this.audioEvent("blocked");
    },
    /** Keeps the recorder delivering its last frames until the returned function is called. */
    holdStop() {
      let finish!: () => void;
      stopHeld = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return () => {
        stopHeld = null;
        finish();
      };
    },
    refuseStarts(refuse: boolean) {
      refuseStart = refuse;
    },
    /** An `onAudioInterruption` event: iOS "began"/"ended"/"blocked", Android "capture_paused"... */
    audioEvent(data: string) {
      for (const listener of listeners.get("onAudioInterruption") ?? []) {
        listener({ data });
      }
    },
  };
}

function setup(options?: { permissionGranted?: boolean }) {
  const fake = fakeTwoWayAudio(options);
  const owners = createMicrophoneOwners();
  const nativeDeps: NativeAudioEngineDeps = {
    native: fake.native,
    playEncodedAudio: async () => 0,
    microphoneOwners: owners,
  };
  const deps: RecordAudioDeps = {
    createEngine: (callbacks, engineOptions) =>
      createNativeAudioEngine(nativeDeps, callbacks, engineOptions),
    owners,
  };
  const appStateListeners = new Set<(state: string) => void>();
  deps.onAppStateChange = (listener) => {
    appStateListeners.add(listener);
    return () => appStateListeners.delete(listener);
  };
  const lifetime = new AbortController();
  const recordAudio = createRecordAudio(lifetime.signal, deps);
  function setAppState(state: string) {
    for (const listener of appStateListeners) listener(state);
  }
  const chunks: number[][] = [];
  const onPcm = (pcm: Uint8Array) => chunks.push([...pcm]);
  function appEngine(callbacks: Partial<AudioEngineCallbacks> = {}) {
    return createNativeAudioEngine(
      nativeDeps,
      { onCaptureData() {}, onVolumeLevel() {}, ...callbacks },
      { captureMode: "dictation" },
    );
  }
  return { fake, recordAudio, lifetime, chunks, onPcm, appEngine, setAppState, appStateListeners };
}

async function untilRecording(fake: ReturnType<typeof fakeTwoWayAudio>) {
  await expect.poll(() => fake.isRecording()).toBe(true);
}

test("delivers PCM until the signal aborts, then frees the microphone and native engine", async () => {
  const h = setup();
  const controller = new AbortController();
  const recording = h.recordAudio(h.onPcm, controller.signal);
  await untilRecording(h.fake);

  h.fake.speak([1, 2, 3, 4]);
  h.fake.speak([5, 6]);
  controller.abort();
  await expect(recording).resolves.toBeUndefined();
  h.fake.speak([7, 8]);

  expect(h.chunks).toEqual([
    [1, 2, 3, 4],
    [5, 6],
  ]);
  expect(h.fake.isRecording()).toBe(false);
  expect(h.fake.hasEngine()).toBe(false);
});

test("a second plugin recording is refused while the first records", async () => {
  const h = setup();
  const controller = new AbortController();
  const first = h.recordAudio(h.onPcm, controller.signal);
  await untilRecording(h.fake);

  await expect(h.recordAudio(h.onPcm, new AbortController().signal)).rejects.toMatchObject({
    reason: "busy",
  });
  h.fake.speak([1]);
  expect(h.chunks).toEqual([[1]]);

  controller.abort();
  await first;
});

test("a denied permission rejects with its reason and releases the microphone", async () => {
  const h = setup({ permissionGranted: false });

  await expect(h.recordAudio(h.onPcm, new AbortController().signal)).rejects.toMatchObject({
    name: "RecordAudioError",
    reason: "permissionDenied",
  });
  // The failed attempt gave the microphone back: the next one fails on permission, not busy.
  await expect(h.recordAudio(h.onPcm, new AbortController().signal)).rejects.toMatchObject({
    reason: "permissionDenied",
  });
});

test("unloading the plugin stops its recording", async () => {
  const h = setup();
  const recording = h.recordAudio(h.onPcm, new AbortController().signal);
  await untilRecording(h.fake);

  h.lifetime.abort();

  await expect(recording).rejects.toMatchObject({ reason: "stopped" });
  expect(h.fake.isRecording()).toBe(false);
  await expect(h.recordAudio(h.onPcm, new AbortController().signal)).rejects.toMatchObject({
    reason: "stopped",
  });
});

test("a system interruption ends the recording", async () => {
  const h = setup();
  const recording = h.recordAudio(h.onPcm, new AbortController().signal);
  await untilRecording(h.fake);

  h.fake.interrupt();

  await expect(recording).rejects.toMatchObject({ reason: "interrupted" });
  expect(h.fake.hasEngine()).toBe(false);
});

// Android pauses the native recorder in the activity's onPause with no JS event, and iOS
// suspends the app; either way the plugin would wait on a recording that went silent.
test("backgrounding the app ends the recording", async () => {
  const h = setup();
  const recording = h.recordAudio(h.onPcm, new AbortController().signal);
  await untilRecording(h.fake);

  h.setAppState("background");

  await expect(recording).rejects.toMatchObject({ reason: "interrupted" });
  expect(h.fake.isRecording()).toBe(false);
  expect(h.fake.hasEngine()).toBe(false);
  expect(h.appStateListeners.size).toBe(0);
});

// "inactive" is the iOS app switcher or a system sheet; capture keeps running.
test("an inactive app keeps recording", async () => {
  const h = setup();
  const controller = new AbortController();
  const recording = h.recordAudio(h.onPcm, controller.signal);
  await untilRecording(h.fake);

  h.setAppState("inactive");
  h.setAppState("active");
  h.fake.speak([1]);

  expect(h.chunks).toEqual([[1]]);
  controller.abort();
  await expect(recording).resolves.toBeUndefined();
  expect(h.appStateListeners.size).toBe(0);
});

// iOS stops the recorder when an interruption begins (a call, Siri) and only reports "ended"
// if it may resume, which can never come.
test("an iOS interruption that begins ends the recording", async () => {
  const h = setup();
  const recording = h.recordAudio(h.onPcm, new AbortController().signal);
  await untilRecording(h.fake);

  h.fake.audioEvent("began");

  await expect(recording).rejects.toMatchObject({ reason: "interrupted" });
  expect(h.fake.hasEngine()).toBe(false);
});

// Android silences the recorder while another app holds the microphone.
test("Android pausing capture ends the recording", async () => {
  const h = setup();
  const recording = h.recordAudio(h.onPcm, new AbortController().signal);
  await untilRecording(h.fake);

  h.fake.audioEvent("capture_paused");

  await expect(recording).rejects.toMatchObject({ reason: "interrupted" });
  expect(h.fake.isRecording()).toBe(false);
  expect(h.fake.hasEngine()).toBe(false);
});

// Paseo's own dictation keeps its behavior: it shows a paused state and waits.
test("dictation is not ended by an interruption that begins or a capture pause", async () => {
  const h = setup();
  const interruptions: string[] = [];
  const availability: boolean[] = [];
  const dictation = h.appEngine({
    onInterruption: () => interruptions.push("interrupted"),
    onCaptureAvailabilityChange: (available) => availability.push(available),
  });
  await dictation.startCapture();

  h.fake.audioEvent("began");
  h.fake.audioEvent("capture_paused");
  h.fake.audioEvent("capture_resumed");

  expect(interruptions).toEqual([]);
  expect(availability).toEqual([false, true]);
  await dictation.stopCapture();
  await dictation.destroy();
});

async function expectPluginCanRecord(h: ReturnType<typeof setup>) {
  const controller = new AbortController();
  const recording = h.recordAudio(h.onPcm, controller.signal);
  await untilRecording(h.fake);
  controller.abort();
  await expect(recording).resolves.toBeUndefined();
}

test("dictation keeps the microphone until its last audio has arrived", async () => {
  const h = setup();
  const dictated: number[][] = [];
  const dictation = h.appEngine({ onCaptureData: (pcm) => dictated.push([...pcm]) });
  await dictation.startCapture();

  const finishStop = h.fake.holdStop();
  const stopping = dictation.stopCapture();
  h.fake.speak([1, 2]);
  await expect(h.recordAudio(h.onPcm, new AbortController().signal)).rejects.toMatchObject({
    reason: "busy",
  });
  expect(dictated).toEqual([[1, 2]]);

  finishStop();
  await stopping;
  await expectPluginCanRecord(h);
  await dictation.destroy();
});

test("two dictation starts at once give the microphone back with one stop", async () => {
  const h = setup();
  const dictation = h.appEngine();
  await Promise.all([dictation.startCapture(), dictation.startCapture()]);
  await dictation.stopCapture();

  await expectPluginCanRecord(h);
  await dictation.destroy();
});

test("a dictation that cannot start gives the microphone back", async () => {
  const h = setup();
  const dictation = h.appEngine();
  h.fake.refuseStarts(true);
  await expect(dictation.startCapture()).rejects.toThrow("Microphone capture could not start.");
  h.fake.refuseStarts(false);

  await expectPluginCanRecord(h);
  await dictation.destroy();
});

test("an onPcm error stops the recording and rejects with that error", async () => {
  const h = setup();
  const failure = new Error("plugin bug");
  const recording = h.recordAudio(() => {
    throw failure;
  }, new AbortController().signal);
  await untilRecording(h.fake);

  h.fake.speak([1]);

  await expect(recording).rejects.toBe(failure);
  expect(h.fake.isRecording()).toBe(false);
});

test("an already aborted signal resolves without opening the microphone", async () => {
  const h = setup();
  const controller = new AbortController();
  controller.abort();

  await expect(h.recordAudio(h.onPcm, controller.signal)).resolves.toBeUndefined();
  expect(h.fake.log).toEqual([]);
});

test("aborting while the recording starts leaves the microphone off", async () => {
  const h = setup();
  const controller = new AbortController();
  const recording = h.recordAudio(h.onPcm, controller.signal);
  controller.abort();

  await expect(recording).resolves.toBeUndefined();
  expect(h.fake.isRecording()).toBe(false);
  expect(h.fake.hasEngine()).toBe(false);
});

test("rejects calls without a callback or signal", async () => {
  const h = setup();
  await expect(
    h.recordAudio(undefined as unknown as (pcm: Uint8Array) => void, new AbortController().signal),
  ).rejects.toThrow("onPcm");
  await expect(h.recordAudio(h.onPcm, undefined as unknown as AbortSignal)).rejects.toThrow(
    "AbortSignal",
  );
});

// In-memory `@react-native-gpui/audio-capture`: one device per app, shared by every engine over it.
function fakeAudioCapture() {
  let capturing = false;
  const log: string[] = [];
  const dataListeners = new Set<(event: { data: string }) => void>();
  const module: AudioCaptureModule = {
    async getPermission() {
      return "granted";
    },
    async requestPermission() {
      return "granted";
    },
    async start() {
      log.push("open");
      capturing = true;
    },
    async stop() {
      log.push("close");
      capturing = false;
    },
    onMicrophoneData(listener) {
      dataListeners.add(listener);
      return { remove: () => void dataListeners.delete(listener) };
    },
    onInputVolumeLevelData: () => ({ remove() {} }),
    onCaptureError: () => ({ remove() {} }),
  };
  return {
    module,
    log,
    isRecording: () => capturing,
    speak(bytes: number[]) {
      if (!capturing) return;
      const data = Buffer.from(Uint8Array.from(bytes)).toString("base64");
      for (const listener of dataListeners) listener({ data });
    },
  };
}

interface Microphone {
  /** "open" and "close" of the one shared recorder, in order. */
  log(): string[];
  isRecording(): boolean;
  speak(bytes: number[]): void;
  createEngine(
    callbacks: AudioEngineCallbacks,
    options: AudioEngineOptions,
    owners: MicrophoneOwners,
  ): AudioEngine;
}

function nativeMicrophone(): Microphone {
  const fake = fakeTwoWayAudio();
  return {
    log: () =>
      fake.log.flatMap((entry) => {
        if (entry === "stopRecording") return ["close"];
        if (entry === "startDictation" || entry === "startRecording") return ["open"];
        return [];
      }),
    isRecording: fake.isRecording,
    speak: (bytes) => fake.speak(bytes),
    createEngine: (callbacks, options, owners) =>
      createNativeAudioEngine(
        { native: fake.native, playEncodedAudio: async () => 0, microphoneOwners: owners },
        callbacks,
        options,
      ),
  };
}

function gpuiMicrophone(): Microphone {
  const fake = fakeAudioCapture();
  return {
    log: () => fake.log,
    isRecording: fake.isRecording,
    speak: fake.speak,
    createEngine: (callbacks, options, owners) =>
      createGpuiAudioEngine(() => fake.module, callbacks, options, owners),
  };
}

function setupOn(microphone: Microphone) {
  const owners = createMicrophoneOwners();
  const recordAudio = createRecordAudio(new AbortController().signal, {
    createEngine: (callbacks, options) => microphone.createEngine(callbacks, options, owners),
    owners,
  });
  const chunks: number[][] = [];
  const onPcm = (pcm: Uint8Array) => chunks.push([...pcm]);
  function appEngine(callbacks: Partial<AudioEngineCallbacks> = {}) {
    return microphone.createEngine(
      { onCaptureData() {}, onVolumeLevel() {}, ...callbacks },
      { captureMode: "dictation" },
      owners,
    );
  }
  return { microphone, recordAudio, chunks, onPcm, appEngine };
}

// Each engine shares one recorder between app dictation and plugin recordings: if the plugin
// stopped after dictation started, its stop would silently end the user's dictation.
test.each([
  ["native", nativeMicrophone],
  ["gpui", gpuiMicrophone],
])(
  "%s: dictation takes the microphone from a plugin recording without being cut off",
  async (_, make) => {
    const h = setupOn(make());
    const recording = h.recordAudio(h.onPcm, new AbortController().signal);
    await expect.poll(() => h.microphone.isRecording()).toBe(true);

    const dictated: number[][] = [];
    const dictation = h.appEngine({ onCaptureData: (pcm) => dictated.push([...pcm]) });
    await dictation.startCapture();

    await expect(recording).rejects.toMatchObject({
      name: "RecordAudioError",
      reason: "interrupted",
    });
    expect(h.microphone.log()).toEqual(["open", "close", "open"]);
    expect(h.microphone.isRecording()).toBe(true);

    h.microphone.speak([9, 9]);
    expect(dictated).toEqual([[9, 9]]);
    expect(h.chunks).toEqual([]);

    await dictation.stopCapture();
    await dictation.destroy();
  },
);

test.each([
  ["native", nativeMicrophone],
  ["gpui", gpuiMicrophone],
])(
  "%s: a plugin cannot record while dictation records, and can once dictation stops",
  async (_, make) => {
    const h = setupOn(make());
    const dictation = h.appEngine();
    await dictation.startCapture();

    await expect(h.recordAudio(h.onPcm, new AbortController().signal)).rejects.toMatchObject({
      reason: "busy",
    });
    expect(h.microphone.isRecording()).toBe(true);

    await dictation.stopCapture();
    const controller = new AbortController();
    const recording = h.recordAudio(h.onPcm, controller.signal);
    await expect.poll(() => h.microphone.isRecording()).toBe(true);
    h.microphone.speak([4, 2]);
    controller.abort();
    await recording;
    expect(h.chunks).toEqual([[4, 2]]);
    expect(h.microphone.isRecording()).toBe(false);
    await dictation.destroy();
  },
);
