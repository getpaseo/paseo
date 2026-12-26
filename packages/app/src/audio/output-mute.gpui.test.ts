import { describe, expect, it } from "vitest";
import { createDictationMuteController } from "@/dictation/audio-source-mute";
import type { AudioCaptureModule } from "./audio-capture-module";
import { AudioCaptureStartError } from "./audio-engine-types";
import { createGpuiAudioEngine } from "./gpui-audio-engine";
import { createGpuiOutputMute, type GpuiSystemOutputMuteModule } from "./output-mute.gpui";

type Listener<T> = (event: T) => void;

class FakeCaptureError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function createFakeAudioCapture(options: { startError?: FakeCaptureError } = {}) {
  const errorListeners = new Set<Listener<{ code: string; message: string }>>();
  let capturing = false;

  const module: AudioCaptureModule = {
    async getPermission() {
      return "granted";
    },
    async requestPermission() {
      return "granted";
    },
    async start() {
      if (options.startError) {
        throw options.startError;
      }
      capturing = true;
    },
    async stop() {
      capturing = false;
    },
    onMicrophoneData() {
      return { remove() {} };
    },
    onInputVolumeLevelData() {
      return { remove() {} };
    },
    onCaptureError(listener) {
      errorListeners.add(listener);
      return { remove: () => void errorListeners.delete(listener) };
    },
  };

  return {
    module,
    isCapturing: () => capturing,
    emitCaptureError(code: string) {
      for (const listener of errorListeners) {
        listener({ code, message: code });
      }
    },
  };
}

describe("createGpuiOutputMute", () => {
  it("reports isSupported without eagerly loading the native module and delegates mute/restore", async () => {
    const calls: string[] = [];
    let loadCount = 0;
    const systemModule: GpuiSystemOutputMuteModule = {
      async muteOutput() {
        calls.push("muteOutput");
      },
      async restoreOutput() {
        calls.push("restoreOutput");
      },
    };

    const outputMute = createGpuiOutputMute(() => {
      loadCount += 1;
      return systemModule;
    });

    expect(outputMute.isSupported).toBe(true);
    expect(loadCount).toBe(0);

    await outputMute.mute();
    await outputMute.restore();
    await outputMute.mute();
    await outputMute.restore();

    expect(loadCount).toBe(1);
    expect(calls).toEqual(["muteOutput", "restoreOutput", "muteOutput", "restoreOutput"]);
  });

  it("swallows native rejections and loader errors so dictation never crashes", async () => {
    const failingCalls = createGpuiOutputMute(() => ({
      async muteOutput() {
        throw new Error("CoreAudio unavailable");
      },
      async restoreOutput() {
        throw new Error("CoreAudio unavailable");
      },
    }));

    await expect(failingCalls.mute()).resolves.toBeUndefined();
    await expect(failingCalls.restore()).resolves.toBeUndefined();

    const failingLoader = createGpuiOutputMute(() => {
      throw new Error("@react-native-gpui/system not linked");
    });

    expect(failingLoader.isSupported).toBe(true);
    await expect(failingLoader.mute()).resolves.toBeUndefined();
    await expect(failingLoader.restore()).resolves.toBeUndefined();
  });

  it("restores system output mute when GPUI microphone capture fails mid-recording", async () => {
    const capture = createFakeAudioCapture();
    const events: string[] = [];
    const outputMute = createGpuiOutputMute(() => ({
      async muteOutput() {
        events.push("muteOutput");
      },
      async restoreOutput() {
        events.push("restoreOutput");
      },
    }));
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });

    const engine = createGpuiAudioEngine(
      () => capture.module,
      {
        onCaptureData() {},
        onVolumeLevel() {},
        onInterruption() {
          controller.handleInterruption(() => {
            events.push("interrupted");
          });
        },
      },
      { captureMode: "dictation" },
    );

    await controller.start(() => engine.startCapture());
    expect(capture.isCapturing()).toBe(true);
    expect(events).toEqual(["muteOutput"]);

    // Mid-recording hardware unplug / CoreAudio failure fires onCaptureError.
    capture.emitCaptureError("E_AUDIO_CAPTURE_FAILED");
    // A second failure event must not double-restore or re-trigger interruption.
    capture.emitCaptureError("E_AUDIO_CAPTURE_FAILED");
    expect(events).toEqual(["muteOutput", "restoreOutput", "interrupted"]);

    // Subsequent cleanup stop is a no-op for output mute.
    await controller.stop(() => engine.stopCapture());
    expect(events).toEqual(["muteOutput", "restoreOutput", "interrupted"]);

    await engine.destroy();
  });

  it("restores system output mute when GPUI microphone capture fails to start", async () => {
    const capture = createFakeAudioCapture({
      startError: new FakeCaptureError("E_AUDIO_CAPTURE_NO_INPUT_DEVICE", "No mic"),
    });
    const calls: string[] = [];
    const outputMute = createGpuiOutputMute(() => ({
      async muteOutput() {
        calls.push("muteOutput");
      },
      async restoreOutput() {
        calls.push("restoreOutput");
      },
    }));
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });
    const engine = createGpuiAudioEngine(
      () => capture.module,
      { onCaptureData() {}, onVolumeLevel() {} },
      { captureMode: "dictation" },
    );

    const failure = await controller
      .start(() => engine.startCapture())
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(AudioCaptureStartError);
    expect((failure as AudioCaptureStartError).reason).toBe("noMicrophone");
    expect(calls).toEqual(["muteOutput", "restoreOutput"]);

    await engine.destroy();
  });
});
