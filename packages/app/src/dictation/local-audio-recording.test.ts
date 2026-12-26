import { describe, expect, it } from "vitest";
import { LocalAudioRecording } from "@/dictation";

const PCM_FORMAT = "audio/pcm;rate=16000;bits=16";

describe("LocalAudioRecording", () => {
  it("starts idle and transitions cleanly through recording, paused, stopped, and discarded phases", () => {
    const recording = new LocalAudioRecording(PCM_FORMAT);
    const reader = recording.asReader();
    let notifications = 0;
    const unsubscribe = reader.subscribe(() => {
      notifications += 1;
    });

    expect(recording.getPhase()).toBe("idle");
    expect(recording.hasBufferedAudio()).toBe(false);
    expect(reader.format).toBe(PCM_FORMAT);
    expect(reader.getChunkCount()).toBe(0);
    expect(reader.isSealed()).toBe(false);

    recording.start();
    expect(recording.getPhase()).toBe("recording");
    expect(notifications).toBe(1);

    recording.append(new Uint8Array([1, 2, 3, 4]));
    expect(recording.hasBufferedAudio()).toBe(true);
    expect(reader.getChunkCount()).toBe(1);
    expect(notifications).toBe(2);

    recording.pause();
    expect(recording.getPhase()).toBe("paused");
    recording.append(new Uint8Array([5, 6]));
    expect(reader.getChunkCount()).toBe(1);

    recording.resume();
    expect(recording.getPhase()).toBe("recording");
    recording.append(new Uint8Array([7, 8]));
    expect(reader.getChunkCount()).toBe(2);

    recording.seal();
    expect(recording.getPhase()).toBe("stopped");
    expect(reader.isSealed()).toBe(true);
    recording.append(new Uint8Array([9, 10]));
    expect(reader.getChunkCount()).toBe(2);

    recording.discard();
    expect(recording.getPhase()).toBe("idle");
    expect(recording.hasBufferedAudio()).toBe(false);
    expect(reader.getChunkCount()).toBe(0);
    expect(reader.isSealed()).toBe(false);
    expect(reader.getChunkBase64(0)).toBeNull();

    const countAfterDiscard = notifications;
    unsubscribe();
    recording.start();
    expect(notifications).toBe(countAfterDiscard);
  });

  it("ignores empty chunks and copies appended bytes so caller buffer reuse cannot corrupt audio", () => {
    const recording = new LocalAudioRecording(PCM_FORMAT);
    recording.start();

    recording.append(new Uint8Array(0));
    expect(recording.getChunkCount()).toBe(0);

    const backing = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x11, 0x22]);
    const view = backing.subarray(1, 5);
    recording.append(view);

    // Mutate original backing buffer after append
    backing.fill(0);

    const reader = recording.asReader();
    expect(reader.getChunkCount()).toBe(1);
    expect(reader.getChunkBase64(0)).toBe(Buffer.from([0xad, 0xbe, 0xef, 0x11]).toString("base64"));
  });

  it("refuses to start a new recording while active or holding unconsumed audio", () => {
    const recording = new LocalAudioRecording(PCM_FORMAT);
    recording.start();
    expect(() => recording.start()).toThrow(/cannot start/i);

    recording.append(new Uint8Array([1, 2]));
    recording.seal();
    expect(() => recording.start()).toThrow(/cannot start/i);

    recording.discard();
    expect(() => recording.start()).not.toThrow();
    expect(recording.getPhase()).toBe("recording");
  });

  it("exposes a strictly read-only AudioBufferReader with no mutation or stop methods", () => {
    const recording = new LocalAudioRecording(PCM_FORMAT);
    const reader = recording.asReader();

    expect(Object.keys(reader).sort()).toEqual([
      "format",
      "getChunkBase64",
      "getChunkCount",
      "isSealed",
      "subscribe",
    ]);
    expect("stop" in reader).toBe(false);
    expect("cancel" in reader).toBe(false);
    expect("discard" in reader).toBe(false);
    expect("append" in reader).toBe(false);
    expect("seal" in reader).toBe(false);
    expect("start" in reader).toBe(false);
  });

  it("encodes Uint8Array chunks to base64 accurately across padding cases, byte values, and large buffers", () => {
    const recording = new LocalAudioRecording(PCM_FORMAT);
    recording.start();

    const samples: Uint8Array[] = [
      new Uint8Array([0x41]),
      new Uint8Array([0x41, 0x42]),
      new Uint8Array([0x41, 0x42, 0x43]),
      new Uint8Array([0x00, 0xff, 0x80, 0x7f]),
      Uint8Array.from({ length: 256 }, (_, index) => index),
      Uint8Array.from({ length: 12_287 }, (_, index) => (index * 31) & 0xff),
      Uint8Array.from({ length: 12_288 }, (_, index) => (index * 17) & 0xff),
      Uint8Array.from({ length: 12_289 }, (_, index) => (index * 13) & 0xff),
      Uint8Array.from({ length: 256 * 1024 + 1 }, (_, index) => (index * 7) & 0xff),
    ];

    for (const sample of samples) {
      recording.append(sample);
    }

    const reader = recording.asReader();
    expect(reader.getChunkCount()).toBe(samples.length);
    expect(reader.getChunkBase64(-1)).toBeNull();
    expect(reader.getChunkBase64(samples.length)).toBeNull();
    expect(reader.getChunkBase64(0.5)).toBeNull();

    for (let seq = 0; seq < samples.length; seq += 1) {
      expect(reader.getChunkBase64(seq)).toBe(Buffer.from(samples[seq]).toString("base64"));
    }
  });

  it("isolates state across multiple independent recording instances", () => {
    const first = new LocalAudioRecording(PCM_FORMAT);
    const second = new LocalAudioRecording(PCM_FORMAT);

    first.start();
    first.append(new Uint8Array([1, 2]));
    second.start();
    second.append(new Uint8Array([3, 4]));
    second.append(new Uint8Array([5, 6]));

    first.discard();

    expect(first.getChunkCount()).toBe(0);
    expect(second.getChunkCount()).toBe(2);
    expect(second.asReader().getChunkBase64(0)).toBe(Buffer.from([3, 4]).toString("base64"));
  });
});
