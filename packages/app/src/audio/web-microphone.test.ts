import { afterEach, expect, test, vi } from "vitest";
import {
  assertWebMicrophoneAvailable,
  connectPcm16Capture,
  requestWebMicrophone,
} from "./web-microphone";

afterEach(() => {
  vi.unstubAllGlobals();
});

function fakeNode() {
  return {
    connected: [] as unknown[],
    disconnected: false,
    connect(target: unknown) {
      this.connected.push(target);
    },
    disconnect() {
      this.disconnected = true;
    },
  };
}

function fakeContext(sampleRate: number) {
  const source = fakeNode();
  const gain = { ...fakeNode(), gain: { value: 1 } };
  const processor = {
    ...fakeNode(),
    onaudioprocess: null as ((event: unknown) => void) | null,
  };
  const destination = {};
  const context = {
    sampleRate,
    destination,
    createMediaStreamSource: () => source,
    createScriptProcessor: () => processor,
    createGain: () => gain,
  } as unknown as AudioContext;
  return {
    context,
    source,
    gain,
    processor,
    process(samples: number[]) {
      processor.onaudioprocess?.({
        inputBuffer: { getChannelData: () => Float32Array.from(samples) },
      });
    },
  };
}

test("captured audio is resampled to 16 kHz PCM16 with a volume level", () => {
  const graph = fakeContext(48000);
  const chunks: Int16Array[] = [];
  const levels: number[] = [];

  const capture = connectPcm16Capture(graph.context, {} as MediaStream, {
    onPcm: (pcm) => chunks.push(pcm),
    onVolumeLevel: (level) => levels.push(level),
  });
  graph.process([0.5, 0.5, 0.5, -1, -1, -1]);

  expect(graph.gain.gain.value).toBe(0);
  expect([...chunks[0]]).toEqual([16384, -32768]);
  expect(levels[0]).toBe(1);

  capture.disconnect();
  graph.process([0.5, 0.5, 0.5]);
  expect(chunks).toHaveLength(1);
  expect([graph.source, graph.processor, graph.gain].every((node) => node.disconnected)).toBe(true);
});

test.each([
  ["NotAllowedError", "permissionDenied"],
  ["NotFoundError", "noMicrophone"],
  ["NotSupportedError", "unsupported"],
  ["AbortError", "startFailed"],
])("a %s from getUserMedia rejects with reason %s", async (name, reason) => {
  const error = Object.assign(new Error("refused"), { name });
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: () => Promise.reject(error) },
  });

  await expect(requestWebMicrophone()).rejects.toMatchObject({
    name: "AudioCaptureStartError",
    reason,
    cause: error,
  });
});

test("an insecure page or a browser without capture is reported before asking", () => {
  vi.stubGlobal("window", {
    isSecureContext: false,
    location: { origin: "http://192.0.2.1:8081" },
    AudioContext: function FakeAudioContext() {},
  });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => undefined } });
  expect(() => assertWebMicrophoneAvailable()).toThrow(
    expect.objectContaining({ reason: "insecureContext" }),
  );

  vi.stubGlobal("window", { isSecureContext: true, location: { origin: "https://example.com" } });
  expect(() => assertWebMicrophoneAvailable()).toThrow(
    expect.objectContaining({ reason: "unsupported" }),
  );
});
