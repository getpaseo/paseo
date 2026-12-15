import { expect, test } from "vitest";
import { createMicrophoneOwners } from "@/audio/microphone-owners";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "@/audio/native-audio-engine";
import type { AudioEngineCallbacks } from "@/audio/audio-engine-types";
import { createRecordAudio, type RecordAudioDeps } from "./record-audio";

type Listener = (event: { data: unknown }) => void;

// In-memory `@getpaseo/expo-two-way-audio`: one native engine and one native recorder per app,
// shared by every JS engine. Microphone data goes to every subscribed JS engine, and any
// engine's `toggleRecording(false)` stops the one recorder.
function fakeTwoWayAudio({ permissionGranted = true }: { permissionGranted?: boolean } = {}) {
  let engine: { recording: boolean } | null = null;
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
    toggleRecording(value: boolean) {
      log.push(`toggleRecording(${value})`);
      if (!engine) return false;
      engine.recording = value;
      return value;
    },
    startDictation() {
      log.push("startDictation");
      if (!engine) return false;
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

// The native module has one recorder: if the plugin stopped after dictation started, its
// toggleRecording(false) would silently end the user's dictation.
test("dictation takes the microphone from a plugin recording without being cut off", async () => {
  const h = setup();
  const recording = h.recordAudio(h.onPcm, new AbortController().signal);
  await untilRecording(h.fake);

  const dictated: number[][] = [];
  const dictation = h.appEngine({ onCaptureData: (pcm) => dictated.push([...pcm]) });
  await dictation.startCapture();

  await expect(recording).rejects.toMatchObject({
    name: "RecordAudioError",
    reason: "interrupted",
  });
  expect(h.fake.log.slice(-2)).toEqual(["toggleRecording(false)", "startDictation"]);
  expect(h.fake.isRecording()).toBe(true);

  h.fake.speak([9, 9]);
  expect(dictated).toEqual([[9, 9]]);
  expect(h.chunks).toEqual([]);
  expect(h.fake.hasEngine()).toBe(true);

  await dictation.stopCapture();
  await dictation.destroy();
});

test("a plugin cannot record while dictation records, and can once dictation stops", async () => {
  const h = setup();
  const dictation = h.appEngine();
  await dictation.startCapture();

  await expect(h.recordAudio(h.onPcm, new AbortController().signal)).rejects.toMatchObject({
    reason: "busy",
  });
  expect(h.fake.isRecording()).toBe(true);
  expect(h.fake.hasEngine()).toBe(true);

  await dictation.stopCapture();
  const controller = new AbortController();
  const recording = h.recordAudio(h.onPcm, controller.signal);
  await untilRecording(h.fake);
  controller.abort();
  await recording;
  await dictation.destroy();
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
