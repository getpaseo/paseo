export interface BufferedAudioChunk {
  chunkIndex: number;
  audio: string;
  format: string;
  id: string;
}

export interface AudioPlaybackScope {
  appendChunk(groupId: string, chunk: BufferedAudioChunk): BufferedAudioChunk[] | null;
  completeGroup(groupId: string): boolean;
  dispose(): void;
}

export function createAudioPlaybackScope(
  buffers: Map<string, BufferedAudioChunk[]>,
  activeGroups: Set<string>,
): AudioPlaybackScope {
  const ownedGroups = new Set<string>();
  let disposed = false;

  return {
    appendChunk(groupId, chunk) {
      if (disposed) {
        return null;
      }
      let chunks = buffers.get(groupId);
      if (!chunks) {
        chunks = [];
        buffers.set(groupId, chunks);
      }
      chunks.push(chunk);
      activeGroups.add(groupId);
      ownedGroups.add(groupId);
      return chunks;
    },
    completeGroup(groupId) {
      if (disposed || !ownedGroups.has(groupId)) {
        return false;
      }
      buffers.delete(groupId);
      activeGroups.delete(groupId);
      ownedGroups.delete(groupId);
      return true;
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const groupId of ownedGroups) {
        buffers.delete(groupId);
        activeGroups.delete(groupId);
      }
      ownedGroups.clear();
    },
  };
}
