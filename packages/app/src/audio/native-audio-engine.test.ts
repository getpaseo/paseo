import { expect, test } from "vitest";
import { fakeTwoWayAudio } from "@/test-utils/fake-native-audio";
import type { AudioEngineCallbacks } from "./audio-engine-types";
import {
  adaptExpoTwoWayAudio,
  createNativeAudioEngine,
  type NativeAudioEngineDeps,
} from "./native-audio-engine";

const recordingCallbacks: AudioEngineCallbacks = {
  onCaptureData() {},
  onVolumeLevel() {},
};

function deps(native: NativeAudioEngineDeps["native"]): NativeAudioEngineDeps {
  return {
    native,
    playEncodedAudio: async () => 0,
  };
}

// Issue #4147: on iPhone, voice mode failed with "Android audio focus is unavailable"
// after the dictation engine was destroyed.
test("voice capture starts after the dictation engine is destroyed", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.initialize();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.startCapture();
  await dictationEngine.stopCapture();
  await dictationEngine.destroy();

  await expect(voiceEngine.startCapture()).resolves.toBeUndefined();
});

test("destroying dictation while voice is capturing keeps the native engine", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.startCapture();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.initialize();
  await dictationEngine.destroy();

  expect(fake.hasEngine()).toBe(true);
  expect(fake.calls.tearDown).toBe(0);
});

// Review on #9051: with voice holding the engine, destroying an active dictation engine must
// still hand back the idle OS audio session so background music resumes (#2866).
test("destroying active dictation releases the idle audio session while voice keeps the engine", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.initialize();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.startCapture();
  await dictationEngine.destroy();

  expect(fake.hasEngine()).toBe(true);
  expect(fake.sessionActive()).toBe(false);
});

test("destroying dictation does not release the session while voice is recording", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  await voiceEngine.startCapture();

  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await dictationEngine.initialize();
  await dictationEngine.destroy();

  expect(fake.sessionActive()).toBe(true);
});

test("destroying the last engine tears the native engine down", async () => {
  const fake = fakeTwoWayAudio();
  const voiceEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);
  const dictationEngine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });
  await voiceEngine.initialize();
  await dictationEngine.initialize();

  await dictationEngine.destroy();
  await voiceEngine.destroy();

  expect(fake.calls.tearDown).toBe(1);
  expect(fake.hasEngine()).toBe(false);
});

test("an engine destroyed while initializing does not keep the native engine", async () => {
  const fake = fakeTwoWayAudio();
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks);

  const initializing = expect(engine.initialize()).rejects.toThrow("Audio engine destroyed");
  await engine.destroy();
  await initializing;

  expect(fake.hasEngine()).toBe(false);
});

test("a failed native recording start rejects with a platform-neutral error", async () => {
  const fake = fakeTwoWayAudio({ captureAvailable: false });
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });

  await expect(engine.startCapture()).rejects.toThrow(/^Microphone capture could not start\.$/);
  await engine.destroy();
});

test("a failed native permission request retains the permission reason and original error", async () => {
  const permissionRequestError = new Error("The current activity is not available.");
  const fake = fakeTwoWayAudio({ permissionRequestError });
  const engine = createNativeAudioEngine(deps(fake.native), recordingCallbacks, {
    captureMode: "dictation",
  });

  await expect(engine.startCapture()).rejects.toMatchObject({
    reason: "permissionDenied",
    cause: permissionRequestError,
  });
  expect(fake.hasEngine()).toBe(false);
  await engine.destroy();
});

test("stopCapture delivers in-flight onMicrophoneData frames until toggleRecording(false) settles and suppresses late telemetry", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const chunks: Uint8Array[] = [];
  const volumes: number[] = [];
  const availability: boolean[] = [];
  let interruptions = 0;
  const engine = createNativeAudioEngine(deps(fake.native), {
    onCaptureData: (pcm) => chunks.push(pcm),
    onVolumeLevel: (level) => volumes.push(level),
    onCaptureAvailabilityChange: (available) => availability.push(available),
    onInterruption: () => {
      interruptions += 1;
    },
  });

  await engine.startCapture();
  fake.emitVolume(0.7);

  const stopBegins = fake.nextStopBegins();
  const stopping = engine.stopCapture();
  await stopBegins;

  // Late telemetry is ignored during drain, while in-flight PCM frames still deliver.
  fake.emitVolume(0.9);
  fake.emitInterruption("capture_paused");
  fake.emitInterruption("blocked");
  fake.emitChunk(new Uint8Array([0x01, 0x02]));
  fake.emitChunk(new Uint8Array([0x03, 0x04]));

  expect(chunks.map((c) => Array.from(c))).toEqual([
    [0x01, 0x02],
    [0x03, 0x04],
  ]);
  expect(volumes).toEqual([0.7, 0]);
  expect(availability).toEqual([true]);
  expect(interruptions).toBe(0);
  expect(fake.sessionActive()).toBe(true);

  fake.finishStop();
  await stopping;

  // After stop resolves, subsequent frames are dropped and the idle session is released.
  fake.emitChunk(new Uint8Array([0x05, 0x06]));
  expect(chunks).toHaveLength(2);
  expect(fake.sessionActive()).toBe(false);
  await engine.destroy();
});

test("stopCapture keeps muted frames suppressed while draining and resets mute afterward", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const chunks: Uint8Array[] = [];
  const engine = createNativeAudioEngine(deps(fake.native), {
    onCaptureData: (pcm) => chunks.push(pcm),
    onVolumeLevel() {},
  });

  await engine.startCapture();
  expect(engine.toggleMute()).toBe(true);

  const stopBegins = fake.nextStopBegins();
  const stopping = engine.stopCapture();
  await stopBegins;

  fake.emitChunk(new Uint8Array([0x01, 0x02]));
  expect(chunks).toEqual([]);

  fake.finishStop();
  await stopping;
  expect(engine.isMuted()).toBe(false);
  await engine.destroy();
});

test("stopCapture resets capture state and mute if stopRecording rejects", async () => {
  const fake = fakeTwoWayAudio();
  const chunks: Uint8Array[] = [];
  const stopError = new Error("native stop failed");
  let failNextStop = true;
  const origStopRecording = fake.native.stopRecording;
  const native: NativeAudioEngineDeps["native"] = {
    ...fake.native,
    stopRecording(options) {
      if (failNextStop) {
        failNextStop = false;
        return Promise.reject(stopError);
      }
      return origStopRecording(options);
    },
  };
  const engine = createNativeAudioEngine(deps(native), {
    onCaptureData: (pcm) => chunks.push(pcm),
    onVolumeLevel() {},
  });

  await engine.startCapture();
  engine.toggleMute();
  await expect(engine.stopCapture()).rejects.toThrow(stopError);

  expect(engine.isMuted()).toBe(false);
  fake.emitChunk(new Uint8Array([0x09, 0x0a]));
  expect(chunks).toEqual([]);

  await engine.startCapture();
  fake.emitChunk(new Uint8Array([0x0b, 0x0c]));
  expect(chunks.map((c) => Array.from(c))).toEqual([[0x0b, 0x0c]]);
  await engine.destroy();
});

test("destroy during stopCapture suppresses further frames and waits for the in-flight stop once", async () => {
  const fake = fakeTwoWayAudio({ holdStop: true });
  const chunks: Uint8Array[] = [];
  const engine = createNativeAudioEngine(deps(fake.native), {
    onCaptureData: (pcm) => chunks.push(pcm),
    onVolumeLevel() {},
  });

  await engine.startCapture();
  const stopBegins = fake.nextStopBegins();
  const stopping = engine.stopCapture();
  await stopBegins;

  const destroying = engine.destroy();
  fake.emitChunk(new Uint8Array([0xaa, 0xbb]));
  expect(chunks).toEqual([]);
  expect(fake.hasEngine()).toBe(true);

  fake.finishStop();
  await Promise.all([stopping, destroying]);
  expect(fake.hasEngine()).toBe(false);
  expect(fake.log.filter((entry) => entry === "stop:begin")).toHaveLength(1);
});

test("synchronous native toggleRecording(false) waits for queued onMicrophoneData before onRecordingChange(false)", async () => {
  const fake = fakeTwoWayAudio({ queuedStopFrame: new Uint8Array([0x11, 0x22]) });
  const chunks: Uint8Array[] = [];
  const engine = createNativeAudioEngine(deps(fake.native), {
    onCaptureData: (pcm) => chunks.push(pcm),
    onVolumeLevel() {},
  });

  await engine.startCapture();
  await engine.stopCapture();

  expect(fake.isRecording()).toBe(false);
  expect(chunks.map((c) => Array.from(c))).toEqual([[0x11, 0x22]]);
  await engine.destroy();
});

test("destroy unblocks a synchronous stopCapture waiting for onRecordingChange(false)", async () => {
  const fake = fakeTwoWayAudio();
  const raw = {
    initialize: fake.native.initialize,
    tearDown: fake.native.tearDown,
    toggleRecording: (value: boolean) =>
      value ? (fake.native.toggleRecording(true) as boolean) : false,
    startDictation: () => fake.native.startDictation() as boolean,
    releaseAudioSession: fake.native.releaseAudioSession,
    playPCMData: fake.native.playPCMData,
    resumePlayback: fake.native.resumePlayback,
    stopPlayback: fake.native.stopPlayback,
    getMicrophonePermissionsAsync: fake.native.getMicrophonePermissionsAsync,
    requestMicrophonePermissionsAsync: fake.native.requestMicrophonePermissionsAsync,
    addExpoTwoWayAudioEventListener: ((
      event: string,
      listener: (ev: { data: Uint8Array }) => void,
    ) => {
      if (event === "onRecordingChange") {
        return { remove() {} };
      }
      return fake.native.addExpoTwoWayAudioEventListener(event as "onMicrophoneData", listener);
    }) as Parameters<typeof adaptExpoTwoWayAudio>[0]["addExpoTwoWayAudioEventListener"],
  };
  const native = adaptExpoTwoWayAudio(raw);
  const chunks: Uint8Array[] = [];
  const engine = createNativeAudioEngine(deps(native), {
    onCaptureData: (pcm) => chunks.push(pcm),
    onVolumeLevel() {},
  });

  await engine.startCapture();
  const stopping = engine.stopCapture();
  await engine.destroy();
  await stopping;

  fake.emitChunk(new Uint8Array([0x99, 0x88]));
  expect(chunks).toEqual([]);
  expect(fake.hasEngine()).toBe(false);
});
