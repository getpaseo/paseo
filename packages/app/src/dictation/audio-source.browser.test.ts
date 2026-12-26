import { afterEach, describe, expect, it } from "vitest";
import { AudioCaptureStartError } from "@/audio";
import { createDictationAudioSource } from "./audio-source.web";

const restoreTasks: Array<() => void> = [];

afterEach(() => {
  while (restoreTasks.length > 0) {
    restoreTasks.pop()?.();
  }
});

function installFakeMicStream() {
  const trackStates = ["live"];
  const fakeStream = {
    getTracks: () => [{ stop: () => void (trackStates[0] = "ended") }],
  } as unknown as MediaStream;
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => fakeStream,
  });
  restoreTasks.push(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: original,
    });
  });
  return { trackStates };
}

function buildPcm16WavBytes(samples: Int16Array, sampleRate: number): Uint8Array {
  const dataSize = samples.byteLength;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const write = (offset: number, value: string) =>
    [...value].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, dataSize, true);
  new Uint8Array(buffer, 44).set(
    new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
  );
  return new Uint8Array(buffer);
}

function installRecorderFallbackStub(wavBytes?: Uint8Array) {
  const originalCreateSource = AudioContext.prototype.createMediaStreamSource;
  const originalRecorder = window.MediaRecorder;
  class StubRecorder extends EventTarget {
    readonly mimeType = "audio/wav";
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      if (wavBytes) {
        this.ondataavailable?.({ data: new Blob([wavBytes.slice()], { type: "audio/wav" }) });
      }
      this.dispatchEvent(new Event("stop"));
    }
  }
  AudioContext.prototype.createMediaStreamSource = () => {
    throw new Error("Force MediaRecorder fallback");
  };
  Object.defineProperty(window, "MediaRecorder", { configurable: true, value: StubRecorder });
  restoreTasks.push(() => {
    AudioContext.prototype.createMediaStreamSource = originalCreateSource;
    Object.defineProperty(window, "MediaRecorder", {
      configurable: true,
      value: originalRecorder,
    });
  });
}

describe("createDictationAudioSource (web & Electron)", () => {
  it("emits raw Uint8Array PCM chunks on the live ScriptProcessorNode path and flushes trailing audio on stop", async () => {
    const mic = installFakeMicStream();
    let processor: {
      onaudioprocess:
        | ((e: { inputBuffer: { getChannelData(ch: number): Float32Array } }) => void)
        | null;
    } | null = null;
    const OriginalAudioContext = window.AudioContext;
    class FakeAudioContext {
      readonly sampleRate = 16000;
      readonly destination = {};
      createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} });
      createScriptProcessor = () => {
        processor = { onaudioprocess: null };
        return Object.assign(processor, { connect: () => {}, disconnect: () => {} });
      };
      createGain = () => ({ gain: { value: 1 }, connect: () => {}, disconnect: () => {} });
      close = async () => {};
    }
    Object.defineProperty(window, "AudioContext", { configurable: true, value: FakeAudioContext });
    restoreTasks.push(() =>
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        value: OriginalAudioContext,
      }),
    );

    const chunks: Uint8Array[] = [];
    const volumes: number[] = [];
    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => chunks.push(pcm),
      onVolumeChange: (level) => volumes.push(level),
    });

    await source.start();
    const samples = new Float32Array(20000).fill(0.25);
    processor!.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBeInstanceOf(Uint8Array);
    expect(chunks[0].byteLength).toBe(32000);
    expect(volumes.at(-1)).toBeGreaterThan(0);

    await source.stop();
    expect(mic.trackStates).toEqual(["ended"]);
    expect(chunks.map((c) => c.byteLength)).toEqual([32000, 8000]);
    expect(volumes.at(-1)).toBe(0);
    await source.dispose();
  });

  it("emits raw Uint8Array PCM chunks on the MediaRecorder fallback and releases mic tracks on stop", async () => {
    const mic = installFakeMicStream();
    installRecorderFallbackStub(
      buildPcm16WavBytes(new Int16Array([1000, -1000, 2000, -2000]), 16000),
    );

    const chunks: Uint8Array[] = [];
    const volumes: number[] = [];
    const source = createDictationAudioSource({
      onPcmSegment: (pcm) => chunks.push(pcm),
      onVolumeChange: (level) => volumes.push(level),
    });

    await source.start();
    await source.stop();

    expect(mic.trackStates).toEqual(["ended"]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBeInstanceOf(Uint8Array);
    expect(chunks[0].byteLength).toBe(8);
    expect(volumes.at(-1)).toBe(0);

    await source.dispose();
    await expect(source.start()).rejects.toThrow("disposed");
  });

  it("blocks insecure contexts on plain web but allows Electron runtimes", async () => {
    const originalSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
    restoreTasks.push(() => {
      if (originalSecure) Object.defineProperty(window, "isSecureContext", originalSecure);
    });

    const webSource = createDictationAudioSource(
      { onPcmSegment: () => {} },
      { isElectronRuntime: () => false },
    );
    await expect(webSource.start()).rejects.toMatchObject({
      name: AudioCaptureStartError.name,
      reason: "insecureContext",
    });

    const mic = installFakeMicStream();
    installRecorderFallbackStub();
    const electronSource = createDictationAudioSource(
      { onPcmSegment: () => {} },
      { isElectronRuntime: () => true },
    );
    await electronSource.start();
    await electronSource.dispose();
    expect(mic.trackStates).toEqual(["ended"]);
  });
});
