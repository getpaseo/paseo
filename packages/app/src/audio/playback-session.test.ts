import { expect, test } from "vitest";
import { createRecordAudio } from "@/plugins/record-audio";
import { fakeTwoWayAudio } from "@/test-utils/fake-native-audio";
import type { AudioEngine, AudioEngineOptions, AudioPlaybackSource } from "./audio-engine-types";
import { createMicrophoneOwners } from "./microphone-owners";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "./native-audio-engine";
import { createPlaybackSession } from "./playback-session";

const WAV: AudioPlaybackSource = {
  type: "audio/wav",
  size: 1,
  arrayBuffer: async () => new ArrayBuffer(1),
};

// The one iOS audio session, driven by the recorder (`expo-two-way-audio`) and by the file player
// (`expo-audio`). `calls` lists every change to it. As in the native module, starting the recorder
// configures the session only when the recorder believes it does not have it.
function setup() {
  const calls: string[] = [];
  const fake = fakeTwoWayAudio();
  const owners = createMicrophoneOwners();
  let finishSwitch: Promise<void> = Promise.resolve();

  const start = (begin: () => boolean | Promise<boolean>) => () => {
    if (!fake.sessionActive()) calls.push("record");
    return begin();
  };
  const releaseAudioSession = () => {
    const had = fake.sessionActive();
    fake.native.releaseAudioSession();
    if (had && !fake.sessionActive()) calls.push("recorder release");
  };
  const native: NativeAudioEngineDeps["native"] = {
    ...fake.native,
    startRecording: start(fake.native.startRecording),
    startDictation: start(fake.native.startDictation),
    releaseAudioSession,
  };

  const sounds: Array<() => void> = [];
  const deps: NativeAudioEngineDeps = {
    native,
    microphoneOwners: owners,
    playbackSession: createPlaybackSession({
      owners,
      async usePlaybackMode() {
        releaseAudioSession();
        await finishSwitch;
        calls.push("playback");
      },
      async deactivate() {
        calls.push("deactivate");
      },
    }),
    playEncodedAudio: () =>
      new Promise((resolve) => {
        calls.push("sound starts");
        sounds.push(() => {
          calls.push("sound ends");
          resolve(1);
        });
      }),
  };
  const engine = (options?: AudioEngineOptions): AudioEngine =>
    createNativeAudioEngine(deps, { onCaptureData() {}, onVolumeLevel() {} }, options);

  // The app plays plugin sounds through the voice mode engine.
  const voice = engine();

  const holders = {
    "voice mode": async () => {
      await voice.startCapture();
      return () => voice.stopCapture();
    },
    dictation: async () => {
      const dictation = engine({ captureMode: "dictation" });
      await dictation.startCapture();
      return () => dictation.stopCapture();
    },
    plugin: async () => {
      const recordAudio = createRecordAudio(new AbortController().signal, {
        createEngine: (callbacks, options) => createNativeAudioEngine(deps, callbacks, options),
        owners,
      });
      const stop = new AbortController();
      const recording = recordAudio(() => undefined, stop.signal);
      await expect.poll(() => fake.isRecording()).toBe(true);
      return () => {
        stop.abort();
        return recording;
      };
    },
  };

  return {
    calls,
    holders,
    async play() {
      const count = sounds.length;
      const ended = voice.play(WAV);
      await expect.poll(() => sounds.length).toBe(count + 1);
      return async () => {
        sounds[count]?.();
        await ended;
        // The queue gives the session back after the sound's promise has resolved.
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
    },
    startPlaying: () => voice.play(WAV),
    /** Keeps the next switch to playback under way until the returned function is called. */
    holdSwitch() {
      let finish!: () => void;
      finishSwitch = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return finish;
    },
  };
}

const HOLDERS = ["voice mode", "dictation", "plugin"] as const;

test.each(HOLDERS)("%s keeps the session while a sound plays during it", async (holder) => {
  const h = setup();

  const stopRecording = await h.holders[holder]();
  const stopSound = await h.play();
  await stopSound();
  await stopRecording();

  expect(h.calls).toEqual(["record", "sound starts", "sound ends", "recorder release"]);
});

test.each(HOLDERS)("%s started during a sound keeps the session when it ends", async (holder) => {
  const h = setup();

  const stopSound = await h.play();
  const stopRecording = await h.holders[holder]();
  await stopSound();
  await stopRecording();

  expect(h.calls).toEqual(["playback", "sound starts", "record", "sound ends", "recorder release"]);
});

test("a recording waits for a switch to playback that is already under way", async () => {
  const h = setup();
  const finishSwitch = h.holdSwitch();

  void h.startPlaying();
  const recording = h.holders.dictation();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.calls).toEqual([]);

  finishSwitch();
  await recording;
  expect(h.calls.filter((call) => call !== "sound starts")).toEqual(["playback", "record"]);
});

test("without a recording the session is given back after the last queued sound", async () => {
  const h = setup();

  const stopFirst = await h.play();
  const second = h.play();
  await stopFirst();
  const stopSecond = await second;
  expect(h.calls).not.toContain("deactivate");
  await stopSecond();

  expect(h.calls).toEqual([
    "playback",
    "sound starts",
    "sound ends",
    "playback",
    "sound starts",
    "sound ends",
    "deactivate",
  ]);
});
