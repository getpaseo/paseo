export type RecordingPhase = "idle" | "recording" | "paused" | "stopped";

export interface AudioBufferReader {
  readonly format: string;
  getChunkCount(): number;
  getChunkBase64(seq: number): string | null;
  isSealed(): boolean;
  subscribe(listener: () => void): () => void;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// Divisible by 3 so padding can only occur at the end of the final block.
const BASE64_ENCODE_BLOCK_BYTES = 12_288;

function encodeBytesToBase64(bytes: Uint8Array): string {
  const length = bytes.length;
  if (length === 0) {
    return "";
  }

  const parts: string[] = [];
  for (let offset = 0; offset < length; offset += BASE64_ENCODE_BLOCK_BYTES) {
    const end = Math.min(offset + BASE64_ENCODE_BLOCK_BYTES, length);
    const fullTripletsEnd = end - ((end - offset) % 3);
    let block = "";
    let index = offset;

    for (; index < fullTripletsEnd; index += 3) {
      const triplet = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
      block +=
        BASE64_ALPHABET[(triplet >> 18) & 0x3f] +
        BASE64_ALPHABET[(triplet >> 12) & 0x3f] +
        BASE64_ALPHABET[(triplet >> 6) & 0x3f] +
        BASE64_ALPHABET[triplet & 0x3f];
    }

    const remaining = end - index;
    if (remaining === 1) {
      const byte0 = bytes[index];
      block += BASE64_ALPHABET[(byte0 >> 2) & 0x3f] + BASE64_ALPHABET[(byte0 << 4) & 0x3f] + "==";
    } else if (remaining === 2) {
      const pair = (bytes[index] << 8) | bytes[index + 1];
      block +=
        BASE64_ALPHABET[(pair >> 10) & 0x3f] +
        BASE64_ALPHABET[(pair >> 4) & 0x3f] +
        BASE64_ALPHABET[(pair << 2) & 0x3f] +
        "=";
    }

    parts.push(block);
  }

  return parts.length === 1 ? parts[0] : parts.join("");
}

/**
 * Offline local dictation recording and raw PCM16 chunk buffer.
 *
 * Exposes only a read-only `AudioBufferReader` to network transport so server
 * failures can never stop capture or wipe buffered audio.
 */
export class LocalAudioRecording {
  readonly format: string;
  private phase: RecordingPhase = "idle";
  private chunks: Uint8Array[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(format: string) {
    this.format = format;
  }

  getPhase(): RecordingPhase {
    return this.phase;
  }

  getChunkCount(): number {
    return this.chunks.length;
  }

  hasBufferedAudio(): boolean {
    return this.chunks.length > 0;
  }

  isSealed(): boolean {
    return this.phase === "stopped";
  }

  start(): void {
    if (this.phase !== "idle" || this.chunks.length > 0) {
      throw new Error(
        `Cannot start recording from phase "${this.phase}" with ${this.chunks.length} buffered chunks`,
      );
    }
    this.phase = "recording";
    this.notify();
  }

  append(chunk: Uint8Array): void {
    if (this.phase !== "recording" || chunk.byteLength === 0) {
      return;
    }
    this.chunks.push(chunk.slice());
    this.notify();
  }

  pause(): void {
    if (this.phase !== "recording") {
      return;
    }
    this.phase = "paused";
    this.notify();
  }

  resume(): void {
    if (this.phase !== "paused") {
      return;
    }
    this.phase = "recording";
    this.notify();
  }

  seal(): void {
    if (this.phase !== "recording" && this.phase !== "paused") {
      return;
    }
    this.phase = "stopped";
    this.notify();
  }

  discard(): void {
    if (this.phase === "idle" && this.chunks.length === 0) {
      return;
    }
    this.chunks = [];
    this.phase = "idle";
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  asReader(): AudioBufferReader {
    return {
      format: this.format,
      getChunkCount: () => this.chunks.length,
      getChunkBase64: (seq: number) => {
        if (!Number.isInteger(seq) || seq < 0 || seq >= this.chunks.length) {
          return null;
        }
        return encodeBytesToBase64(this.chunks[seq]);
      },
      isSealed: () => this.phase === "stopped",
      subscribe: (listener: () => void) => this.subscribe(listener),
    };
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}
