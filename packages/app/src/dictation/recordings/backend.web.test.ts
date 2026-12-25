import { indexedDB as fakeIndexedDb } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { createDictationRecordingBackend } from "./backend.web";
import type { DictationRecording } from "./types";

globalThis.indexedDB = fakeIndexedDb;

let databaseSequence = 0;

function createBackend() {
  const databaseName = `dictation-recordings-test-${databaseSequence++}`;
  return { databaseName, backend: createDictationRecordingBackend({ databaseName }) };
}

function recording(id: string, createdAt = 1): DictationRecording {
  return { id, createdAt, durationMs: 1000, outcome: { kind: "pending" } };
}

/** Writes raw rows the way an older version, a crash or another tab could leave them. */
async function putRaw(databaseName: string, storeName: string, values: unknown[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction([storeName], "readwrite");
    for (const value of values) transaction.objectStore(storeName).put(value);
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("error", () => reject(transaction.error));
  });
  db.close();
}

async function storedIds(databaseName: string, storeName: string): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const request = db.transaction([storeName], "readonly").objectStore(storeName).getAllKeys();
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  db.close();
  return keys.map(String).sort();
}

describe("IndexedDB dictation recording backend", () => {
  it("skips malformed metadata and audio when loading", async () => {
    const { databaseName, backend } = createBackend();
    await backend.writeRecording(recording("good"), ["AAAA"]);
    await putRaw(databaseName, "metadata", [
      { id: "no-outcome", createdAt: 2, durationMs: 1 },
      { id: "bad-outcome", createdAt: 3, durationMs: 1, outcome: { kind: "transcribed" } },
    ]);
    await putRaw(databaseName, "audio", [{ id: "bad-audio", segments: [1, 2] }]);

    expect(await backend.listMetadata()).toEqual([recording("good")]);
    expect(await backend.readSegments("good")).toEqual(["AAAA"]);
    expect(await backend.readSegments("bad-audio")).toBeNull();
  });

  it("does not keep the audio when the metadata cannot be stored", async () => {
    const { databaseName, backend } = createBackend();
    const uncloneable = {
      ...recording("a"),
      outcome: { kind: "failed", error: (() => "x") as unknown as string },
    } satisfies DictationRecording;

    await expect(backend.writeRecording(uncloneable, ["AAAA"])).rejects.toThrow();

    expect(await storedIds(databaseName, "audio")).toEqual([]);
    expect(await storedIds(databaseName, "metadata")).toEqual([]);
  });

  it("removes unfinished and malformed saves, keeping complete ones", async () => {
    const { databaseName, backend } = createBackend();
    await backend.writeRecording(recording("complete"), ["AAAA"]);
    await putRaw(databaseName, "audio", [
      { id: "audio-only", segments: ["AAAA"] },
      { id: "malformed", segments: ["AAAA"] },
    ]);
    await putRaw(databaseName, "metadata", [
      recording("metadata-only"),
      { id: "malformed", createdAt: "yesterday" },
    ]);

    await backend.removeUnfinished();

    expect(await storedIds(databaseName, "metadata")).toEqual(["complete"]);
    expect(await storedIds(databaseName, "audio")).toEqual(["complete"]);
  });

  it("does not recreate a removed recording when its outcome arrives late", async () => {
    const { databaseName, backend } = createBackend();
    await backend.writeRecording(recording("a"), ["AAAA"]);
    await backend.remove("a");

    const updated = await backend.updateMetadata("a", (current) => ({
      ...current,
      outcome: { kind: "transcribed", text: "late" },
    }));

    expect(updated).toBe(false);
    expect(await storedIds(databaseName, "metadata")).toEqual([]);
  });
});
