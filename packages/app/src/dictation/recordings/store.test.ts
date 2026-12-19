import { Buffer } from "buffer";
import { describe, expect, it, vi } from "vitest";
import { createDictationRecordingStore, pcmDurationMs } from "./store";
import type { DictationRecording, DictationRecordingBackend } from "./types";

class MemoryBackend implements DictationRecordingBackend {
  metadata = new Map<string, DictationRecording>();
  audio = new Map<string, string[]>();
  calls: string[] = [];

  async listMetadata() {
    return [...this.metadata.values()];
  }
  async writeRecording(recording: DictationRecording, segments: string[]) {
    this.audio.set(recording.id, segments);
    this.metadata.set(recording.id, recording);
  }
  async updateMetadata(id: string, update: (recording: DictationRecording) => DictationRecording) {
    this.calls.push(`update:${id}`);
    const current = this.metadata.get(id);
    if (!current) {
      return false;
    }
    this.metadata.set(id, update(current));
    return true;
  }
  async readSegments(id: string) {
    return this.audio.get(id) ?? null;
  }
  async remove(id: string) {
    this.calls.push(`remove:${id}`);
    this.metadata.delete(id);
    this.audio.delete(id);
  }
  async removeUnfinished() {
    this.calls.push("removeUnfinished");
    for (const id of this.audio.keys()) {
      if (!this.metadata.has(id)) this.audio.delete(id);
    }
    for (const id of this.metadata.keys()) {
      if (!this.audio.has(id)) this.metadata.delete(id);
    }
  }
}

/** Holds updateMetadata until released, to overlap it with other operations. */
class GatedBackend extends MemoryBackend {
  private release: (() => void) | null = null;
  private onUpdateStarted: () => void = () => undefined;
  readonly updateStarted = new Promise<void>((resolve) => {
    this.onUpdateStarted = resolve;
  });

  override async updateMetadata(
    id: string,
    update: (recording: DictationRecording) => DictationRecording,
  ) {
    this.onUpdateStarted();
    await new Promise<void>((resolve) => {
      this.release = resolve;
    });
    return super.updateMetadata(id, update);
  }

  releaseUpdate() {
    this.release?.();
  }
}

// One second of 16 kHz PCM16.
const ONE_SECOND = Buffer.alloc(32_000).toString("base64");

describe("dictation recording store", () => {
  it("saves a recording as pending with its audio and duration", async () => {
    const backend = new MemoryBackend();
    const store = createDictationRecordingStore(backend);

    await store.save({ id: "a", createdAt: 1, segments: [ONE_SECOND, ONE_SECOND] });

    expect(await store.list()).toEqual([
      { id: "a", createdAt: 1, durationMs: 2000, outcome: { kind: "pending" } },
    ]);
    expect(await store.loadSegments("a")).toEqual([ONE_SECOND, ONE_SECOND]);
  });

  it("records the outcome of each transcription attempt", async () => {
    const store = createDictationRecordingStore(new MemoryBackend());
    await store.save({ id: "a", createdAt: 1, segments: [ONE_SECOND] });

    await store.setOutcome("a", { kind: "empty", reason: "no-transcript" });
    expect((await store.list())[0].outcome).toEqual({ kind: "empty", reason: "no-transcript" });

    await store.setOutcome("a", { kind: "transcribed", text: "hello" });
    expect((await store.list())[0].outcome).toEqual({ kind: "transcribed", text: "hello" });
  });

  it("keeps only the newest recordings", async () => {
    const backend = new MemoryBackend();
    const store = createDictationRecordingStore(backend, { maxRecordings: 2 });

    await store.save({ id: "old", createdAt: 1, segments: [ONE_SECOND] });
    await store.save({ id: "mid", createdAt: 2, segments: [ONE_SECOND] });
    await store.save({ id: "new", createdAt: 3, segments: [ONE_SECOND] });

    expect((await store.list()).map((recording) => recording.id)).toEqual(["new", "mid"]);
    expect(backend.audio.has("old")).toBe(false);
  });

  it("ignores outcomes for recordings that were already removed", async () => {
    const backend = new MemoryBackend();
    const store = createDictationRecordingStore(backend);
    await store.save({ id: "a", createdAt: 1, segments: [ONE_SECOND] });
    await store.remove("a");

    await store.setOutcome("a", { kind: "transcribed", text: "late" });

    expect(await store.list()).toEqual([]);
  });

  it("clears unfinished saves before its first operation", async () => {
    const backend = new MemoryBackend();
    backend.audio.set("orphan", [ONE_SECOND]);
    backend.metadata.set("no-audio", {
      id: "no-audio",
      createdAt: 1,
      durationMs: 0,
      outcome: { kind: "pending" },
    });
    const store = createDictationRecordingStore(backend);

    expect(await store.list()).toEqual([]);
    expect(backend.audio.size).toBe(0);
    await store.list();
    expect(backend.calls.filter((call) => call === "removeUnfinished")).toHaveLength(1);
  });

  it("does not let a removal overlap an outcome update", async () => {
    const backend = new GatedBackend();
    const store = createDictationRecordingStore(backend);
    await store.save({ id: "a", createdAt: 1, segments: [ONE_SECOND] });

    const outcome = store.setOutcome("a", { kind: "transcribed", text: "late" });
    await backend.updateStarted;
    const removal = store.remove("a");
    await Promise.resolve();
    expect(backend.calls).not.toContain("remove:a");
    backend.releaseUpdate();
    await Promise.all([outcome, removal]);

    expect(backend.calls.slice(-2)).toEqual(["update:a", "remove:a"]);
    expect(await store.list()).toEqual([]);
    expect(await store.loadSegments("a")).toBeNull();
  });

  it("notifies subscribers after each change", async () => {
    const store = createDictationRecordingStore(new MemoryBackend());
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    await store.save({ id: "a", createdAt: 1, segments: [ONE_SECOND] });
    await store.setOutcome("a", { kind: "failed", error: "offline" });
    await store.remove("a");
    await store.setOutcome("a", { kind: "failed", error: "late" });
    unsubscribe();
    await store.save({ id: "b", createdAt: 2, segments: [ONE_SECOND] });

    expect(listener).toHaveBeenCalledTimes(3);
  });
});

describe("pcmDurationMs", () => {
  it("measures decoded PCM bytes, not base64 length", () => {
    expect(pcmDurationMs([Buffer.alloc(16_000).toString("base64")])).toBe(500);
  });
});
