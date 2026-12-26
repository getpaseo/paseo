import { describe, expect, it } from "vitest";
import { createAudioPlaybackScope, type BufferedAudioChunk } from "./session-audio-playback-state";

function chunk(chunkIndex: number): BufferedAudioChunk {
  return {
    chunkIndex,
    audio: "AAAA",
    format: "pcm",
    id: `chunk-${chunkIndex}`,
  };
}

describe("session audio playback state", () => {
  it("clears incomplete groups and recomputes playing state when the client is disposed", () => {
    const buffers = new Map<string, BufferedAudioChunk[]>();
    const activeGroups = new Set<string>();
    const clientScope = createAudioPlaybackScope(buffers, activeGroups);

    clientScope.appendChunk("interrupted", chunk(0));
    expect(buffers.has("interrupted")).toBe(true);
    expect(activeGroups.size).toBe(1);

    clientScope.dispose();

    expect(buffers.size).toBe(0);
    expect(activeGroups.size).toBe(0);
    expect(activeGroups.size > 0).toBe(false);
  });

  it("does not touch groups owned by a newer client", () => {
    const buffers = new Map<string, BufferedAudioChunk[]>();
    const activeGroups = new Set<string>();
    const oldClient = createAudioPlaybackScope(buffers, activeGroups);
    const newClient = createAudioPlaybackScope(buffers, activeGroups);

    oldClient.appendChunk("old-client", chunk(0));
    newClient.appendChunk("new-client", chunk(0));
    oldClient.dispose();

    expect(buffers.has("old-client")).toBe(false);
    expect(buffers.get("new-client")).toEqual([chunk(0)]);
    expect(activeGroups).toEqual(new Set(["new-client"]));
    expect(activeGroups.size > 0).toBe(true);

    newClient.dispose();
    expect(buffers.size).toBe(0);
    expect(activeGroups.size).toBe(0);
  });

  it("ignores late chunks and completions from a disposed client", () => {
    const buffers = new Map<string, BufferedAudioChunk[]>();
    const activeGroups = new Set<string>();
    const oldClient = createAudioPlaybackScope(buffers, activeGroups);
    const newClient = createAudioPlaybackScope(buffers, activeGroups);

    newClient.appendChunk("shared-group", chunk(0));
    oldClient.dispose();

    expect(oldClient.appendChunk("shared-group", chunk(1))).toBeNull();
    expect(oldClient.completeGroup("shared-group")).toBe(false);
    expect(buffers.get("shared-group")).toEqual([chunk(0)]);
    expect(activeGroups).toEqual(new Set(["shared-group"]));
  });

  it("removes a completed group on the normal final-chunk path", () => {
    const buffers = new Map<string, BufferedAudioChunk[]>();
    const activeGroups = new Set<string>();
    const clientScope = createAudioPlaybackScope(buffers, activeGroups);

    clientScope.appendChunk("normal", chunk(0));
    clientScope.appendChunk("normal", chunk(1));
    expect(buffers.get("normal")).toHaveLength(2);
    expect(activeGroups.has("normal")).toBe(true);

    expect(clientScope.completeGroup("normal")).toBe(true);
    expect(buffers.size).toBe(0);
    expect(activeGroups.size).toBe(0);
  });
});
