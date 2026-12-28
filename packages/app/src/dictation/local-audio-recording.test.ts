import { describe, expect, it } from "vitest";
import {
  DEFAULT_PCM_DICTATION_FORMAT,
  LocalAudioRecording,
  type AudioBufferReader,
} from "./local-audio-recording";

function makeSequentialBytes(length: number, offset = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index + offset) & 0xff;
  }
  return bytes;
}

describe("LocalAudioRecording", () => {
  it("tracks offline recording lifecycle phases without losing buffered chunks", () => {
    const recording = new LocalAudioRecording();
    const reader = recording.asReader();
    const notifications: string[] = [];
    const unsubscribe = reader.subscribe(() => {
      notifications.push(`${recording.getPhase()}:${reader.getChunkCount()}:${reader.isSealed()}`);
    });

    expect(recording.format).toBe(DEFAULT_PCM_DICTATION_FORMAT);
    expect(reader.format).toBe(DEFAULT_PCM_DICTATION_FORMAT);
    expect(recording.getPhase()).toBe("idle");
    expect(recording.hasBufferedAudio()).toBe(false);
    expect(recording.getTotalByteLength()).toBe(0);
    expect(reader.isSealed()).toBe(false);

    expect(recording.append(new Uint8Array([1, 2]))).toBe(false);
    expect(recording.getChunkCount()).toBe(0);

    recording.start();
    expect(recording.getPhase()).toBe("recording");

    const chunk0 = new Uint8Array([1, 2, 3, 4]);
    const chunk1 = new Uint8Array([5, 6]);
    expect(recording.append(chunk0)).toBe(true);
    expect(recording.append(new Uint8Array(0))).toBe(false);

    recording.pause();
    expect(recording.getPhase()).toBe("paused");
    expect(recording.append(new Uint8Array([9, 9]))).toBe(false);

    recording.resume();
    expect(recording.getPhase()).toBe("recording");
    expect(recording.append(chunk1)).toBe(true);

    recording.stopAndSeal();
    expect(recording.getPhase()).toBe("stopped");
    expect(reader.isSealed()).toBe(true);
    expect(recording.hasBufferedAudio()).toBe(true);
    expect(recording.getChunkCount()).toBe(2);
    expect(recording.getTotalByteLength()).toBe(6);
    expect(recording.getChunks()).toEqual([chunk0, chunk1]);

    expect(recording.append(new Uint8Array([7, 8]))).toBe(false);
    expect(recording.getChunkCount()).toBe(2);

    expect(() => recording.start()).toThrow();
    expect(recording.getChunkCount()).toBe(2);

    recording.discard();
    expect(recording.getPhase()).toBe("idle");
    expect(recording.hasBufferedAudio()).toBe(false);
    expect(recording.getChunkCount()).toBe(0);
    expect(recording.getTotalByteLength()).toBe(0);
    expect(reader.isSealed()).toBe(false);

    unsubscribe();
    recording.start();
    expect(notifications).toEqual([
      "recording:0:false",
      "recording:1:false",
      "paused:1:false",
      "recording:1:false",
      "recording:2:false",
      "stopped:2:true",
      "idle:0:false",
    ]);
  });

  it("supports stopAndDiscard from recording, paused, and stopped phases", () => {
    const recording = new LocalAudioRecording({ format: "audio/pcm;rate=24000;bits=16" });

    recording.start();
    recording.append(new Uint8Array([10, 20, 30]));
    recording.stopAndDiscard();
    expect(recording.getPhase()).toBe("idle");
    expect(recording.getChunkCount()).toBe(0);
    expect(recording.getTotalByteLength()).toBe(0);

    recording.start();
    recording.append(new Uint8Array([40, 50]));
    recording.pause();
    recording.stopAndDiscard();
    expect(recording.getPhase()).toBe("idle");
    expect(recording.hasBufferedAudio()).toBe(false);

    recording.start();
    expect(recording.getPhase()).toBe("recording");
    expect(recording.format).toBe("audio/pcm;rate=24000;bits=16");
  });

  it("exposes a strictly read-only AudioBufferReader with no mutators", () => {
    const recording = new LocalAudioRecording();
    const reader: AudioBufferReader = recording.asReader();

    expect(Object.isFrozen(reader)).toBe(true);
    expect(Object.keys(reader).sort()).toEqual([
      "format",
      "getChunkBase64",
      "getChunkCount",
      "isSealed",
      "subscribe",
    ]);

    const readerRecord = reader as unknown as Record<string, unknown>;
    const forbidden = [
      "start",
      "append",
      "pause",
      "resume",
      "stop",
      "cancel",
      "seal",
      "stopAndSeal",
      "stopAndDiscard",
      "discard",
    ];
    for (const key of forbidden) {
      expect(readerRecord[key]).toBeUndefined();
    }
  });

  it("isolates stored bytes from Uint8Array and Buffer scratch reuse while exposing direct read views", () => {
    const recording = new LocalAudioRecording();
    const uint8Scratch = new Uint8Array([1, 2, 3, 4]);
    const bufferScratch = Buffer.from([5, 6, 7, 8]);
    recording.start();
    recording.append(uint8Scratch);
    recording.append(bufferScratch);

    // Mutating caller scratch buffers after append must not corrupt stored or sealed audio.
    recording.stopAndSeal();
    uint8Scratch.fill(0xff);
    bufferScratch.fill(0x00);

    const firstSnapshot = recording.getChunks();
    const secondSnapshot = recording.getChunks();
    expect(firstSnapshot[0]).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(firstSnapshot[1]).toEqual(new Uint8Array([5, 6, 7, 8]));
    expect(firstSnapshot[0]).toBe(secondSnapshot[0]);
    expect(recording.asReader().getChunkBase64(0)).toBe(
      Buffer.from([1, 2, 3, 4]).toString("base64"),
    );
    expect(recording.asReader().getChunkBase64(1)).toBe(
      Buffer.from([5, 6, 7, 8]).toString("base64"),
    );

    (firstSnapshot as Uint8Array[]).push(new Uint8Array([9]));
    expect(recording.getChunkCount()).toBe(2);
    expect(recording.getTotalByteLength()).toBe(8);
  });

  it.each([
    { label: "1 byte (== padding)", bytes: new Uint8Array([0x4d]) },
    { label: "2 bytes (= padding)", bytes: new Uint8Array([0x4d, 0x61]) },
    { label: "3 bytes (no padding)", bytes: new Uint8Array([0x4d, 0x61, 0x6e]) },
    { label: "all 256 byte values", bytes: makeSequentialBytes(256) },
    {
      label: "subarray with non-zero byteOffset",
      bytes: makeSequentialBytes(64).subarray(13, 44),
    },
    { label: "large 300 KiB chunk without stack overflow", bytes: makeSequentialBytes(307_200, 7) },
  ])("encodes RFC-4648 base64 on demand for $label", ({ bytes }) => {
    const recording = new LocalAudioRecording();
    const reader = recording.asReader();
    recording.start();
    recording.append(bytes);

    expect(reader.getChunkBase64(-1)).toBeNull();
    expect(reader.getChunkBase64(0.5)).toBeNull();
    expect(reader.getChunkBase64(1)).toBeNull();
    expect(reader.getChunkBase64(0)).toBe(Buffer.from(bytes).toString("base64"));
  });
});
